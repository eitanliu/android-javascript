import { calculation, durableDemo, openDurable, submitRound } from '../durable.mjs'
import { createSandbox } from '../codemode.mjs'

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
  const plain = await durableDemo()
  const sandbox = await createSandbox()
  try {
    const code = await durableDemo(sandbox)
    const branch = await conversation(sandbox)
    const ordered = await replay(sandbox)
    const lifecycle = await sandboxLifecycle()
    return { plain, code, branch, ordered, lifecycle }
  } finally {
    await sandbox.close()
  }
}
