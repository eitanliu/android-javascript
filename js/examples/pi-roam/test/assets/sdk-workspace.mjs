import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { validateToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { CodingTools } from '@earendil-works/pi-durable/tools'
import { McpClient, StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp'

// 由测试宿主从实际 MCP 连接发现工具。普通对话直接调用，Durable 只通过默认 Code Mode 沙箱调用。
async function discover(client, transport, alias, name, durable) {
  await client.connect(transport)
  const tool = (await client.listTools()).find(item => item.name === name)
  if (!tool) throw Error('MISSING_MCP_TOOL')
  return defineTool({
    name: 'mcp__' + alias + '__' + tool.name,
    description: tool.description,
    callers: durable ? ['tools'] : ['model'],
    parameters: tool.inputSchema,
    structuredOutputSchema: tool.outputSchema,
    async execute(args) {
      const result = await client.callTool(tool.name, args)
      return { output: result.content, structuredOutput: result.structuredContent, isError: !!result.isError }
    },
  })
}

// Pi AI 把工具调用交给调用方。用官方编码工具的声明和执行函数，保留原始调用编号与回复消息。
async function ordinary({ models, model }, options, tools, context) {
  const { directory, home, previous, apiKey } = options
  const file = directory + '/messages.json'
  const history = previous ? JSON.parse(await readFile(file, 'utf8')) : []
  const env = new NodeExecutionEnv({ cwd: home })
  const available = [...CodingTools.tools, ...tools]
  const declarations = available.map(({ name, description, parameters }) => ({ name, description, parameters }))
  async function invoke(call) {
    const tool = available.find(item => item.name === call.name)
    if (!tool || !call.id) throw Error('UNKNOWN_TOOL')
    const args = tool.prepareArguments?.(call.arguments) ?? call.arguments
    const parsed = validateToolCall(declarations, { ...call, arguments: args })
    let text = ''
    const result = await tool.execute(parsed, {
      env, caller: 'model',
      output(chunk) { text += chunk },
      retainedOutput() { return { text, truncated: false } },
    }, context)
    return {
      role: 'toolResult', toolName: call.name, toolCallId: call.id, isError: !!result.isError,
      content: result.output ?? [{ type: 'text', text }], timestamp: Date.now(),
    }
  }
  return {
    history,
    async send(prompt) {
      const items = [{ role: 'user', content: prompt, timestamp: Date.now() }]
      const changes = []
      while (true) {
        const stream = models.stream(model, { messages: [...history, ...items], tools: declarations }, {
          apiKey: apiKey || 'keyless', headers: apiKey ? undefined : { Authorization: null, 'X-Api-Key': null },
          signal: context.abortSignal, maxRetries: 0,
        })
        let text = ''
        for await (const event of stream) {
          if (event.type === 'text_delta' && event.delta) changes.push(text += event.delta)
        }
        const reply = await stream.result()
        items.push(reply)
        if (reply.stopReason !== 'toolUse') break
        const calls = reply.content.filter(block => block.type === 'toolCall')
        if (calls.length !== 1 || items.length !== 2) throw Error('TOOL_MISMATCH')
        items.push(await invoke(calls[0]))
      }
      history.push(...items)
      await writeFile(file, JSON.stringify(history))
      return { items, changes }
    },
    close: () => env.cleanup(BACKGROUND_CONTEXT),
  }
}

async function transcript(root, range, context) {
  const messages = []
  let cursor
  do {
    const page = await root.entries({ ...range, order: 'ascending' }, 50, cursor, context)
    for (const item of page.items) messages.push(...item.model ?? [])
    cursor = page.next
  } while (cursor)
  return messages
}

// Harness 在恢复时直接重开原 JSONL。工具运行、工具结果、后续生成与日志提交都交给正式执行器。
async function durableSession({ models, model }, { directory, home }, tools, sandbox, context) {
  const registry = createRegistry()
  registry.install(CodingTools)
  registry.install(defineExtension({ name: 'workspace-mcp', tools }))
  registry.install(createCodemodeExtension({ sandbox, models: false }))
  const storage = await openNodeJsonlStorage(directory, context, { fsync: true })
  const harness = await Harness.open(storage, {
    models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? home }),
    settings: { stream: { maxRetries: 0 }, retry: { maxRetries: 0 } },
  }, context)
  try {
    const agent = { model: { provider: model.provider, modelId: model.id }, cwd: home }
    const root = await harness.root(context, { agent })
    harness.resume()
    const history = await transcript(root, {}, context)
    return {
      history,
      async send(prompt) {
        const task = await root.submit({ type: 'input', content: prompt }, context)
        const settled = await task.wait(context)
        if (settled.status !== 'done' || settled.type !== 'input') throw Error('INCOMPLETE_TASK')
        const range = { minEntryId: settled.entry, maxEntryId: settled.answer }
        return { items: await transcript(root, range, context) }
      },
      close: () => harness.close(BACKGROUND_CONTEXT),
    }
  } catch (error) {
    await harness.close(BACKGROUND_CONTEXT)
    throw error
  }
}

globalThis.verifySdkWorkspace = async (options, provider, progress) => {
  const { home, directory, mcp, sdk } = options
  const context = withAbortSignal(AbortSignal.timeout(150000), BACKGROUND_CONTEXT)
  const durable = sdk === 'durable'
  const sandbox = durable ? new CodemodeSandbox() : undefined
  const clients = []
  let conversation
  try {
    await mkdir(directory, { recursive: true })
    const tools = []
    if (!options.previous) {
      for (const [alias, name, transport] of [
        ['workspace', 'inspect', new StdioTransport({ command: process.execPath, args: ['workspace-mcp.mjs'], cwd: home })],
        ['counter', 'finish', new StreamableHttpTransport({ url: mcp })],
      ]) {
        const client = new McpClient({ name: alias, version: '1.0.0' })
        clients.push(client)
        tools.push(await discover(client, transport, alias, name, durable))
        progress(alias + '-listed')
      }
    }
    const models = provider(options)
    conversation = durable
      ? await durableSession(models, options, tools, sandbox, context)
      : await ordinary(models, options, tools, context)
    const send = async (phase, prompt, expected, verify) => {
      const { items, changes } = await conversation.send(prompt)
      return globalThis.workspaceResult(phase, expected, items, changes, verify)
    }
    return await globalThis.workspaceTurns(send, conversation.history, options, progress)
  } finally {
    try {
      await conversation?.close()
    } finally {
      await Promise.allSettled(clients.map(client => client.close()))
      await sandbox?.close()
    }
  }
}
