const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker } = require('node:worker_threads')
const shared = new SharedArrayBuffer(32)
const bytes = new Uint8Array(shared)
const numbers = new Int32Array(shared, 4, 2)
bytes[0] = 5
const worker = new Worker(`
  const { workerData, parentPort } = require('worker_threads')
  const { bytes, numbers, shared } = workerData
  numbers[0] = bytes[0] * 2
  parentPort.postMessage([bytes.buffer === shared, numbers.buffer === shared, numbers.byteOffset])
  parentPort.once('message', data => {
    numbers[1] = bytes[1] + data[0]
    data[1] = 40
    parentPort.postMessage('done')
    bytes[3] = 77
  })
`, { eval: true, workerData: { shared, bytes, numbers } })
const exit = once(worker, 'exit')
assert.deepEqual((await once(worker, 'message'))[0], [true, true, 4])
assert.equal(numbers[0], 10)
bytes[1] = 35
const later = new Uint8Array(new SharedArrayBuffer(4))
later[0] = 7
assert.throws(() => worker.postMessage(shared, [shared]), { name: 'DataCloneError' })
const reply = once(worker, 'message')
worker.postMessage(later)
assert.deepEqual(await reply, ['done'])
assert.equal(numbers[1], 42)
assert.equal(later[1], 40)
assert.deepEqual(await exit, [0])
assert.equal(bytes[3], 77)

// 同一位置的递增操作必须各自得到不同的旧值，不能丢失另一个线程的写入。
const count = new Int32Array(new SharedArrayBuffer(4))
async function compete() {
  const peer = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads')
    const old = []
    for (let i = 0; i < 16; i++) old.push(Atomics.add(workerData, 0, 1))
    parentPort.postMessage(old)
  `, { eval: true, workerData: count })
  const exit = once(peer, 'exit')
  const [old] = await once(peer, 'message')
  assert.deepEqual(await exit, [0])
  return old
}
const results = await Promise.all([compete(), compete()])
assert.deepEqual(results.flat().sort((a, b) => a - b), Array.from({ length: 32 }, (_, i) => i))
assert.equal(count[0], 32)
'ok'
