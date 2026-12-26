import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import {
  AssistantEntry, Harness, MemoryStorage, createRegistry, defineExtension, defineTool,
} from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'

// 让模型仅通过 Code Mode 调用工具；普通工具示例也允许模型直接调用。
export function installArithmetic(registry, sandbox, record) {
  const multiply = defineTool({
    name: 'multiply',
    description: 'Multiply two numbers.',
    callers: sandbox ? ['tools'] : ['model', 'tools'],
    replay: 'safe',
    parameters: {
      type: 'object', required: ['a', 'b'], additionalProperties: false,
      properties: { a: { type: 'number' }, b: { type: 'number' } },
    },
    structuredOutputSchema: { type: 'number' },
    execute: async ({ a, b }) => {
      const value = a * b
      if (!Number.isFinite(value)) throw Error('Invalid product')
      await record({ a, b, value })
      return { output: [{ type: 'text', text: String(value) }], structuredOutput: value }
    },
  })
  registry.install(defineExtension({ name: 'arithmetic', tools: [multiply] }))
  if (sandbox) registry.install(createCodemodeExtension({ sandbox, models: false }))
}

// 模型只负责发出预定的调用和转述真实结果，执行、记录和去重均由 Harness 负责。
export async function openDurable({ storage = new MemoryStorage(), sandbox, extensions = [], onWake } = {}) {
  const models = createModels()
  const local = fauxProvider()
  models.setProvider(local.provider)
  const model = local.getModel()
  const registry = createRegistry()
  const calls = []
  for (const extension of extensions) registry.install(extension)
  installArithmetic(registry, sandbox, call => calls.push(call))
  const harness = await Harness.open(storage, { models, registry, onWake }, context)
  try {
    const agent = { model: { provider: model.provider, modelId: model.id } }
    const root = await harness.root(context, { agent })
    return { harness, root, local, calls, context }
  } catch (error) {
    await harness.close(context)
    throw error
  }
}

export function answerFromTool({ messages }) {
  const result = messages.at(-1)
  if (result?.role !== 'toolResult' || result.isError) return fauxAssistantMessage('Tool failed')
  const last = result.content.filter(item => item.type === 'text').at(-1)
  return fauxAssistantMessage(last?.text.trim() || 'No output')
}

export async function submitRound(session, requestId, name, args, conversation = session.root) {
  const { local } = session
  const call = fauxToolCall(name, args, { id: 'call_' + requestId })
  local.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' }), answerFromTool])
  const input = { type: 'input', content: 'Run ' + name, requestId }
  const submission = await conversation.submit(input, context)
  const settled = await submission.wait(context)
  if (settled.status !== 'done') throw Error('Submission ' + settled.status)
  const answer = await conversation.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
  const { items } = await conversation.entries({ minEntryId: settled.entry, maxEntryId: settled.answer }, 3, undefined, context)
  const result = items.find(item => item.kind === 'pi.tool-result')?.model[0]
  if (!result || result.toolCallId !== call.id) throw Error('Missing tool result')
  return {
    input, submission, settled, result,
    answer: answer.model[0].content.map(item => item.text).join(''),
  }
}

export const calculation = `const product = await tools.multiply({ a: 6, b: 7 })
store('product', product)
text(product)`

export async function durableDemo(sandbox, code = calculation, directory) {
  const storage = directory ? await openNodeJsonlStorage(directory, context, { fsync: true }) : undefined
  const session = await openDurable({ sandbox, storage })
  try {
    const id = directory ? randomUUID() : 'example'
    const step = sandbox
      ? await submitRound(session, id, 'codemode', { code })
      : await submitRound(session, id, 'multiply', { a: 6, b: 7 })
    const again = await session.root.submit(step.input, context)
    const duplicate = await again.wait(context)
    const nested = step.result.details?.calls ?? []
    if (step.result.isError) throw Error(step.result.content.map(item => item.text).join('\n'))
    return {
      answer: step.answer, status: step.settled.status,
      sameSubmission: again.id === step.submission.id && duplicate.answer === step.settled.answer,
      modelCalls: session.local.state.callCount, calls: session.calls,
      nested: nested.map(call => [call.name, call.status]),
    }
  } finally {
    await session.harness.close(context)
  }
}
