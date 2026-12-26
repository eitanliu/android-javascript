import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { AssistantEntry, defineExtension, defineSignal, defineTool } from '@earendil-works/pi-durable'
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node'
import { createSandbox } from './codemode.mjs'
import { answerFromTool, openDurable, submitRound } from './durable.mjs'

const input = { type: 'input', content: 'Calculate and wait for an increment', requestId: 'calculation' }
const increment = defineSignal({ name: 'sample.increment', version: 1, schema: { type: 'number' } })
const code = `const product = await tools.multiply({ a: 6, b: 7 })
const amount = await tools.increment({ product })
store('product', product)
text(product + amount)`

function waitingTool(state) {
  return defineTool({
    name: 'increment',
    description: 'Wait for the next number.',
    callers: ['tools'],
    replay: 'safe',
    parameters: { type: 'object', required: ['product'], properties: { product: { type: 'number' } } },
    structuredOutputSchema: { type: 'number' },
    async execute({ product }, api, ctx) {
      const signal = await api.readSignal(increment, 'amount', ctx)
      if (!signal) {
        state.taskId = api.taskId
        return { kind: 'sleep', signals: [increment.key('amount')], checkpoint: { product } }
      }
      if (signal.kind !== 'value' || api.checkpoint?.product !== product) throw Error('Invalid checkpoint')
      state.product = api.checkpoint.product
      state.reason = api.wake.reason
      return { output: [{ type: 'text', text: String(signal.value) }], structuredOutput: signal.value }
    },
  })
}

// 两次打开各自建立模型、注册表、沙箱和存储。SQLite 使用默认线程沙箱，JSONL 保持原来的重放环境。
async function withStorage(location, options, action) {
  const sqlite = options?.storage === 'sqlite'
  const sandbox = sqlite ? new CodemodeSandbox() : await createSandbox()
  try {
    const state = {}
    const parked = Promise.withResolvers()
    const extensions = [defineExtension({ name: 'waitForNumber', tools: [waitingTool(state)] })]
    const storage = sqlite
      ? await openDatabase(location, options.prefix)
      : await openNodeJsonlStorage(location, context, { fsync: true })
    const session = await openDurable({
      storage, sandbox, extensions,
      onWake(wake) {
        if (!wake.active && state.taskId !== undefined) parked.resolve()
      },
    })
    try {
      return await action(session, state, parked.promise)
    } finally {
      await session.harness.close(context)
    }
  } finally {
    await sandbox.close()
  }
}

async function openDatabase(file, prefix) {
  const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node')
  return openNodeSqliteStorage(file, { prefix })
}

// 挂起时不传出计算结果，下一次打开只需要定位提交和工具任务的标识。
export function park(location, options) {
  return withStorage(location, options, async ({ root, local, calls }, state, parked) => {
    const request = options?.requestId ? { ...input, requestId: options.requestId } : input
    const call = fauxToolCall('codemode', { code }, { id: 'call_' + request.requestId })
    local.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' })])
    const submission = await root.submit(request, context)
    await Promise.race([parked, submission.wait(context).then(result => {
      throw Error('Submission ended before parking: ' + result.status)
    })])
    return {
      ticket: { submissionId: submission.id, taskId: state.taskId, ...(options?.requestId ? { requestId: options.requestId } : {}) },
      modelCalls: local.state.callCount, products: calls.length,
    }
  })
}

export function resume(location, ticket, amount = 1, options) {
  return withStorage(location, options, async (session, state) => {
    const { root, harness, local, calls } = session
    const submission = await harness.submission(ticket.submissionId, context)
    if (!submission) throw Error('Missing submission')
    const record = await submission.status(context)
    if (ticket.requestId && record.requestId !== ticket.requestId) throw Error('Mismatched submission')
    local.setResponses([answerFromTool])
    harness.resume()
    // 进程可能在信号写入后或结果提交后退出。重开已完成的任务时直接读取原结果。
    let delivery
    if (record.status !== 'done') {
      delivery = await harness.signal(ticket.taskId, increment, 'amount', amount, context)
      if (!['delivered', 'duplicate', 'closed'].includes(delivery)) throw Error('Signal not delivered: ' + delivery)
    }
    const settled = await submission.wait(context)
    if (settled.status !== 'done') throw Error('Submission ' + settled.status)
    if (state.product === undefined) {
      const task = await harness.waitForTask(ticket.taskId, context)
      state.product = task.input.call.arguments.product
      if (state.product === undefined) throw Error('Missing task input')
    }
    const entry = await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context)
    const before = local.state.callCount
    const request = ticket.requestId ? { ...input, requestId: ticket.requestId } : input
    const again = await root.submit(request, context)
    const duplicate = await again.wait(context)
    const duplicateCalls = local.state.callCount - before
    const nextId = ticket.requestId ? 'read-' + ticket.requestId : 'read-product'
    const next = await submitRound(session, nextId, 'codemode', { code: "text(load('product') * 2)" })
    if (next.result.isError) throw Error('Failed to load product')
    return {
      status: settled.status, delivery, reason: state.reason, product: state.product,
      answer: entry.model[0].content.map(item => item.text).join(''),
      sameSubmission: again.id === submission.id && duplicate.answer === settled.answer,
      duplicateCalls, products: calls.length, next: next.answer,
    }
  })
}
