import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { createRegistry, defineExtension, defineSignal, defineTool, Harness, ToolTask } from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

const permit = defineSignal({ name: 'sample.permit', version: 1, schema: { type: 'boolean' } })
const code = `
  const values = []
  for (const id of ['one', 'two', 'three']) values.push(await tools.record({ id }))
  text(values.join(','))
`

// 前两个阶段保持原 Harness 和 VM 的生命周期，交给测试进程直接中断，不调用 close。
export async function interruptAt(path, storageType, phase) {
  const effects = []
  const recording = defineTool({
    name: 'record', description: 'Record one label.', callers: ['tools'], replay: 'safe',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    structuredOutputSchema: { type: 'string' },
    async execute({ id }, api, ctx) {
      if (id !== 'one' && !(await api.readSignal(permit, id, ctx))) {
        return { kind: 'sleep', signals: [permit.key(id)], checkpoint: { id } }
      }
      effects.push(id)
      return { structuredOutput: id, output: [{ type: 'text', text: id }] }
    },
  })
  const models = createModels()
  const local = fauxProvider()
  models.setProvider(local.provider)
  const sandbox = new CodemodeSandbox()
  const extension = createCodemodeExtension({ sandbox, models: false })
  const replay = Promise.withResolvers()
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'sample', tools: [recording] }))
  registry.install({
    ...extension,
    tools: extension.tools.map(tool => tool.name !== 'codemode' || phase !== 'replay' ? tool : {
      ...tool,
      async execute() {
        // 第二个进程已提交第二个工具的结果，重放刚开始时挂起，第三个进程不应重做它。
        replay.resolve()
        await new Promise(() => {})
      },
    }),
  })
  const storage = storageType === 'sqlite' ? await openNodeSqliteStorage(path) : await openNodeJsonlStorage(path, context, { fsync: true })
  const harness = await Harness.open(storage, { models, registry }, context)
  const model = local.getModel()
  const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } })
  const tasks = async () => (await harness.commit(tx => tx.scanTasks({ kind: ToolTask.definition.name }, 20), context)).items
  const current = async () => (await tasks()).find(task => task.input.kind === 'model')
  async function parked(id) {
    for (;;) {
      const records = await tasks()
      if (records.some(task => task.input.kind === 'model' && task.state.status === 'terminal')) {
        throw Error('Script ended before waiting for ' + id)
      }
      const step = records.find(task => task.input.kind === 'nested' && task.input.call.arguments.id === id)
      if (step?.state.status === 'sleeping' && records.some(task => task.state.status === 'waiting') &&
          !harness.wake().active) return step.id
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  if (phase === 'park') {
    local.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' })])
    await root.submit({ type: 'input', content: 'Record three labels', requestId: 'record' }, context)
    await parked('two')
    return { effects }
  }
  local.setResponses([fauxAssistantMessage('done')])
  const restarts = (await current()).restarts ?? 0
  harness.resume()
  const id = phase === 'replay' ? 'two' : 'three'
  const delivery = await harness.signal(await parked(id), permit, id, true, context)
  if (delivery !== 'delivered') throw Error('Signal ' + delivery)
  if (phase === 'replay') {
    await replay.promise
    return { effects, restarts }
  }
  try {
    await harness.waitForIdle(context)
    const entries = (await root.entries({}, 20, undefined, context)).items
    const reply = entries.find(entry => entry.kind === 'pi.tool-result').model[0]
    const output = reply.content.filter(item => item.type === 'text').at(-1).text.trim()
    return { effects, restarts, output, error: reply.isError, calls: (await tasks()).length }
  } finally {
    await harness.close(context)
    await sandbox.close()
  }
}
