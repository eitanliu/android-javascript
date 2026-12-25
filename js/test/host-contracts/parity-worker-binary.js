const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker } = require('node:worker_threads')
const seed = new Uint8Array(1024 * 1024 + 5)
seed[0] = 37
seed[seed.length - 1] = 46
const worker = new Worker(`
  const { parentPort, workerData } = require('node:worker_threads')
  const base = workerData[0] + workerData[workerData.length - 1]
  parentPort.on('message', input => {
    if (input.stop) {
      parentPort.close()
      return
    }
    const { bytes, view, end, number } = input
    bytes[0] += base
    parentPort.postMessage({ number, bytes, view, end, empty: input.empty }, [bytes.buffer])
  })
`, { eval: true, workerData: seed })
seed.fill(0)
const exit = once(worker, 'exit')
const received = []
worker.on('message', data => received.push(data))
const pooled = Buffer.from('shared')
assert.throws(() => worker.postMessage(pooled, [pooled.buffer]), { name: 'DataCloneError' })
assert.equal(pooled.toString(), 'shared')
for (let number = 0; number < 4; number++) {
  const bytes = new Uint8Array(1024 * 1024 + number)
  bytes[0] = number
  bytes[bytes.length - 1] = 100 - number
  const end = Uint8Array.of(222, number)
  const view = new DataView(bytes.buffer, bytes.length - 2, 2)
  const payload = { number, bytes, view, end, empty: new ArrayBuffer(0) }
  worker.postMessage(payload, number % 2 ? [bytes.buffer] : [])
  if (number % 2) assert.equal(bytes.byteLength, 0)
  else bytes.fill(1)
  end.fill(0)
}
worker.postMessage({ stop: true })
assert.deepEqual(await exit, [0])
assert.equal(received.length, 4)
for (const [index, result] of received.entries()) {
  assert.equal(result.number, index)
  assert.equal(result.bytes[0], 83 + index)
  assert.equal(result.view.buffer, result.bytes.buffer)
  assert.equal(result.view.getUint8(1), 100 - index)
  assert.deepEqual(result.end, Uint8Array.of(222, index))
  assert.equal(result.empty.byteLength, 0)
}
'ok'
