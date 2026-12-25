const assert = require('node:assert/strict')
const { once } = require('node:events')
const { locks, Worker } = require('node:worker_threads')
assert.equal(locks, navigator.locks)
assert.equal(Object.prototype.toString.call(locks), '[object LockManager]')
await assert.rejects(locks.request('-reserved', () => {}), { name: 'NotSupportedError' })
await assert.rejects(locks.request('x', { mode: 'invalid' }, () => {}), { code: 'ERR_INVALID_ARG_VALUE' })
await assert.rejects(locks.request('x', { steal: true, ifAvailable: true }, () => {}), { name: 'NotSupportedError' })
await assert.rejects(locks.request('x', { mode: 'shared', steal: true }, () => {}), { name: 'NotSupportedError' })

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
assert.deepEqual(await locks.query(), { held: [], pending: [] })
'ok'
