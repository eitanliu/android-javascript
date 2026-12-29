const assert = require('node:assert/strict')
const { once } = require('node:events')
const { locks, Worker } = require('node:worker_threads')
assert.equal(locks, navigator.locks)
assert.equal(Object.prototype.toString.call(locks), '[object LockManager]')
await assert.rejects(locks.request('x', false, () => {}), { code: 'ERR_INVALID_ARG_TYPE' })
await assert.rejects(locks.request('x', { signal: null }, () => {}), { code: 'ERR_INVALID_ARG_TYPE' })
await assert.rejects(locks.request('-reserved', () => {}), { name: 'NotSupportedError' })
await assert.rejects(locks.request('x', { mode: 'invalid' }, () => {}), { code: 'ERR_INVALID_ARG_VALUE' })
await assert.rejects(locks.request('x', { steal: true, ifAvailable: true }, () => {}), { name: 'NotSupportedError' })
await assert.rejects(locks.request('x', { mode: 'shared', steal: true }, () => {}), { name: 'NotSupportedError' })
const rejected = AbortSignal.abort(Error('already cancelled'))
await assert.rejects(locks.request('x', { signal: rejected }, () => assert.fail('not granted')),
  error => error === rejected.reason)
await assert.rejects(locks.request('x', { ifAvailable: true, signal: new AbortController().signal }, () => {}),
  { name: 'NotSupportedError' })

// 抢占会拒绝原请求，但原回调仍可继续运行。原回调结束不能释放新持有者的锁。
const acquired = Promise.withResolvers()
const proceed = Promise.withResolvers()
const finished = Promise.withResolvers()
const previous = locks.request('stolen', async () => {
  acquired.resolve()
  await proceed.promise
  finished.resolve()
})
await acquired.promise
const stolen = assert.rejects(previous, { name: 'AbortError', code: 20 })
const replacement = await locks.request('stolen', { steal: true }, async lock => {
  await stolen
  proceed.resolve()
  await finished.promise
  assert.equal(await locks.request(lock.name, { ifAvailable: true }, other => other), null)
  return lock.mode
})
assert.equal(replacement, 'exclusive')

// 同名共享锁可以并存。独占请求排队期间检查取消原因，异步回调拒绝后应释放所有权。
await locks.request('shared', { mode: 'shared' }, async first => {
  assert.equal(first.name, 'shared')
  assert.equal(first.mode, 'shared')
  assert.equal(Object.prototype.toString.call(first), '[object Lock]')
  const held = (await locks.query()).held.find(item => item.name === first.name)
  assert.equal(held.mode, 'shared')
  assert.equal(held.clientId, 'node-' + process.pid + '-0')
  const result = await locks.request('shared', { mode: 'shared', ifAvailable: true }, second => second.mode)
  assert.equal(result, 'shared')
  const abort = new AbortController()
  const stopped = locks.request('shared', { signal: abort.signal }, () => assert.fail('cancelled lock granted'))
  const reason = Error('cancel')
  abort.abort(reason)
  await assert.rejects(stopped, error => error === reason)
})
await assert.rejects(locks.request('throw', async () => { throw Error('callback') }), /callback/)
assert.equal(await locks.request('throw', { ifAvailable: true }, lock => lock.name), 'throw')

// 以消息确认实际授予，不依据启动耗时或计时器推断跨线程竞争结果。
const worker = new Worker(`
  const { parentPort, locks } = require('node:worker_threads')
  locks.request('worker-owned', async lock => {
    const release = new Promise(resolve => parentPort.once('message', resolve))
    parentPort.postMessage([lock.name, lock.mode])
    await release
  })
`, { eval: true })
const exit = once(worker, 'exit')
try {
  assert.deepEqual(await once(worker, 'message'), [['worker-owned', 'exclusive']])
  assert.equal(await locks.request('worker-owned', { ifAvailable: true }, lock => lock), null)
  const waiting = locks.request('worker-owned', lock => lock.mode)
  const state = await locks.query()
  const holder = state.held.find(item => item.name === 'worker-owned')
  const queued = state.pending.find(item => item.name === 'worker-owned')
  assert.equal(holder, undefined)
  assert.equal(queued.mode, 'exclusive')
  assert.equal(queued.clientId, 'node-' + process.pid + '-0')
  worker.postMessage('release')
  assert.equal(await waiting, 'exclusive')
  assert.deepEqual(await exit, [0])
} finally {
  await worker.terminate()
}

// 终止持锁线程。原生引擎可在下一次同名请求时处理遗留队列，后来者不能越过已排队的请求。
const holder = new Worker(`
  const { parentPort, locks } = require('node:worker_threads')
  locks.request('terminate-owner', async lock => {
    const wait = new Promise(resolve => parentPort.once('message', resolve))
    parentPort.postMessage(lock.name)
    await wait
  })
`, { eval: true })
const release = Promise.withResolvers()
const entered = Promise.withResolvers()
try {
  assert.deepEqual(await once(holder, 'message'), ['terminate-owner'])
  const queued = locks.request('terminate-owner', async lock => {
    entered.resolve(lock.name)
    await release.promise
    return lock.mode
  })
  const pending = (await locks.query()).pending.filter(item => item.name === 'terminate-owner')
  assert.equal(pending.length, 1)
  assert.equal(await holder.terminate(), 1)
  assert.equal(await locks.request('terminate-owner', { ifAvailable: true }, lock => lock), null)
  assert.equal(await entered.promise, 'terminate-owner')
  release.resolve()
  assert.equal(await queued, 'exclusive')
} finally {
  release.resolve()
  await holder.terminate()
}
assert.deepEqual(await locks.query(), { held: [], pending: [] })
'ok'
