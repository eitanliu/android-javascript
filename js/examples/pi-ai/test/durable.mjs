import { calculation, openDurable, submitRound } from '../durable.mjs'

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
