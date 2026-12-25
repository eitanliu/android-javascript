import { calculation, durableDemo, openDurable, submitRound } from '../durable.mjs'
import { createSandbox } from '../codemode.mjs'
import { createModels } from '@earendil-works/pi-ai/models'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { quickStart } from '../quick-start.mjs'
import { textReplies } from './responses.mjs'
import { withWorkerSandbox } from '../isolated.mjs'

// 原包自己加载 WASM、创建共享中断标志并启动 Worker。等实际退出再确认没有遗留执行。
export async function workerFixture() {
  const exits = []
  let released = 0
  const sandbox = new CodemodeSandbox({
    onWorkerStarted: exited => exits.push(exited),
    acquireWorker: () => () => { released++ },
  })
  let result
  try {
    const code = await durableDemo(sandbox)
    const branch = await conversation(sandbox)
    const ordered = await replay(sandbox)
    const controller = new AbortController()
    sandbox.registerTool({
      name: 'started',
      execute() {
        setTimeout(() => controller.abort(), 35)
        return true
      },
    })
    const busy = await sandbox.execute('await tools.started(); for (;;) {}', { signal: controller.signal })
    await Promise.all(exits)
    const next = await sandbox.execute('return 6 * 7')
    result = { code, branch, ordered, aborted: busy.error?.kind, next: next.value }
  } finally {
    await sandbox.close()
    await Promise.all(exits)
  }
  return { ...result, started: exits.length, released }
}

export function isolatedFixture() {
  return withWorkerSandbox(async sandbox => {
    const result = await durableDemo(sandbox, `
      const values = await Promise.all([tools.multiply({ a: 6, b: 7 }), tools.multiply({ a: 8, b: 9 })])
      text(values.join(','))
    `)
    const ordered = await replay(sandbox)
    return { result, ordered }
  })
}

// 按官方快速开始运行原始提供程序和 SDK。此用例只在传输层提供固定回复，测试密钥不发往网络。
export async function documentedQuickStart() {
  const models = createModels({
    authContext: {
      env: async name => name === 'OPENAI_API_KEY' ? 'local-example' : undefined,
      fileExists: async () => false,
    },
  })
  models.setProvider(openaiProvider())
  const model = { provider: 'openai', modelId: 'gpt-6-sol' }
  const { responses } = textReplies('Pa', 'ris')
  const original = globalThis.fetch
  const requests = []
  try {
    globalThis.fetch = async (url, init) => {
      const data = JSON.parse(init.body)
      const headers = new Headers(init.headers)
      requests.push({
        path: new URL(url).pathname, model: data.model, stream: data.stream,
        question: data.input.at(-1).content[0].text, authenticated: headers.get('authorization') === 'Bearer local-example',
      })
      return new Response(responses.first + responses.last, { headers: { 'content-type': 'text/event-stream' } })
    }
    const result = await quickStart('What is the capital of France?', { models, model })
    return { requests, result }
  } finally {
    globalThis.fetch = original
  }
}

// 只比较持久化语义，剔除每次运行都会变化的 ID、计时和模型生成时间。
export async function conversation(sandbox) {
  const session = await openDurable({ sandbox })
  const { harness, root, context } = session
  try {
    const tools = await root.agent(context)
    const call = (id, code, target = root) => submitRound(session, id, 'codemode', { code }, target)
    const start = await call('first', calculation)
    const branch = await root.fork(start.settled.answer, { ownership: { kind: 'ownerless' } }, context)
    const updated = await call('update', "store('product', 45); text(load('product'))")
    const inherited = await call('fork', "text(load('product') * 2)", branch)
    const discovery = await call('discover', "text(await api('multiply'))")
    const globals = await call('globals', "text([typeof process, typeof require, typeof host, typeof android, typeof fetch].join(','))")
    const nested = await call('recursive', "await tools.codemode({ code: 'text(1)' })")
    const failed = await call('failure', "throw new Error('sample failure')")
    const after = await call('after', "text(load('product'))")
    const errorText = step => step.result.content.map(item => item.text).join('\n')
    return {
      offered: tools.tools.map(tool => tool.name),
      callable: tools.callable.map(tool => tool.name),
      values: [start.answer, updated.answer, inherited.answer, after.answer],
      signature: discovery.answer.includes('tools.multiply('),
      globals: globals.answer,
      recursiveRejected: nested.result.isError && errorText(nested).includes('tools.codemode does not exist'),
      scriptError: failed.result.isError && errorText(failed).includes('sample failure'),
      products: session.calls.map(call => call.value),
    }
  } finally {
    await harness.close(context)
  }
}

// 两个结果按相反顺序抵达，脚本必须按 seq 消费，使用给定的时钟和随机种子。
export async function replay(sandbox) {
  const calls = []
  let fingerprint
  const run = sandbox.start(`
    const before = [Date.now(), Math.random()]
    const first = tools.double(3).then(value => [value, Date.now()])
    const second = tools.double(7).then(value => [value, Date.now()])
    store('total', (await first)[0] + (await second)[0])
    return [before, await first, await second]
  `, {
    startedAt: 1000, seed: 1234, tools: [{ name: 'double' }],
    onStarted(value) { fingerprint = value },
    onCall(call) {
      calls.push(call)
      if (calls.length === 2) {
        run.deliver(2, 1200, call.id, { ok: true, value: call.args * 2 })
        run.deliver(1, 1100, calls[0].id, { ok: true, value: calls[0].args * 2 })
      }
    },
  })
  const result = await run.result
  if (!result.ok) throw Error(result.error.message)
  return { fingerprint, calls, value: result.value, writes: result.storeWrites, during: result.during }
}

// 观察真实工具取消、脚本异常和中断后的可用性。循环有自然终点，只有该项测试降低沙箱中断预算。
export async function sandboxLifecycle() {
  const sandbox = await createSandbox({ interruptBudget: 50 })
  try {
    const controller = new AbortController()
    let aborted = false
    sandbox.registerTool({
      name: 'hold',
      execute(_, { signal }) {
        const pending = new Promise(resolve => signal.addEventListener('abort', () => {
          aborted = true
          resolve('cancelled')
        }, { once: true }))
        controller.abort()
        return pending
      },
    })
    const stop = await sandbox.execute('await tools.hold()', { signal: controller.signal })
    const failed = await sandbox.execute("store('discard', 1); throw new Error('rollback')")
    const timeout = await sandbox.execute('for (let n = 0; n < 10000000; n++) {}')
    const next = await sandbox.execute("text(typeof load('discard')); return 6 * 7")
    return {
      stopped: stop.error?.kind, aborted, failed: failed.error?.kind,
      saved: !!failed.storeWrites, interrupted: timeout.error?.kind,
      next: next.value, output: next.output,
    }
  } finally {
    await sandbox.close()
  }
}

export async function durableFixtures() {
  const quick = await documentedQuickStart()
  const plain = await durableDemo()
  const sandbox = await createSandbox()
  try {
    const code = await durableDemo(sandbox)
    const branch = await conversation(sandbox)
    const ordered = await replay(sandbox)
    const lifecycle = await sandboxLifecycle()
    return { quick, plain, code, branch, ordered, lifecycle }
  } finally {
    await sandbox.close()
  }
}
