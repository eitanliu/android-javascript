const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker } = require('node:worker_threads')

// 消息往返和缓冲区转移完成后终止仍在监听的线程。重复终止不应再次触发退出。
const worker = new Worker(`
  const { parentPort } = require('node:worker_threads')
  parentPort.on('message', packet => parentPort.postMessage([packet.label, ...packet.bytes]))
`, { eval: true })
try {
  const events = []
  worker.on('exit', code => events.push(code))
  await once(worker, 'online')
  assert.throws(() => worker.postMessage(), { code: 'ERR_MISSING_ARGS' })
  const bytes = Uint8Array.of(0, 128, 255)
  const received = once(worker, 'message')
  worker.postMessage({ label: 'binary', bytes }, [bytes.buffer])
  assert.equal(bytes.byteLength, 0)
  assert.deepEqual(await received, [['binary', 0, 128, 255]])
  assert.equal(await worker.terminate(), 1)
  assert.equal(await worker.terminate(), undefined)
  assert.equal(worker.postMessage('after exit'), undefined)
  assert.deepEqual(events, [1])
} finally {
  await worker.terminate()
}
'ok'
