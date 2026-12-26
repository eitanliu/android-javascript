const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Blob, File } = require('node:buffer')
const { Worker } = require('node:worker_threads')

// 构造、工作线程回传和后续消息均应保留同一数据图内的引用，接收端获取独立对象。
const bytes = Uint8Array.of(0, 65, 255, 9)
const blob = new Blob([bytes]).slice(1, 3, 'APP/Binary')
const file = new File(['甲', '乙'], '示例.txt', { type: 'Text/Plain', lastModified: 1234 })
const initial = { blob, alias: blob, file, empty: new Blob() }
initial.self = initial
const worker = new Worker([
  "const { parentPort, workerData } = require('node:worker_threads')",
  "parentPort.on('message', data => parentPort.postMessage(data))",
  'parentPort.postMessage(workerData)',
].join('\n'), { eval: true, workerData: initial })
try {
  const [copy] = await once(worker, 'message')
  assert.equal(copy.self, copy)
  assert.equal(copy.blob, copy.alias)
  assert.notEqual(copy.blob, blob)
  assert.ok(copy.blob instanceof Blob)
  assert.equal(copy.blob.type, 'app/binary')
  assert.equal(copy.empty.size, 0)
  assert.deepEqual([...await copy.blob.bytes()], [65, 255])
  assert.ok(copy.file instanceof File)
  assert.equal(copy.file.name, '示例.txt')
  assert.equal(copy.file.lastModified, 1234)
  assert.equal(copy.file.type, 'text/plain')
  assert.equal(await copy.file.text(), '甲乙')
  assert.throws(() => worker.postMessage(blob, [blob]), { name: 'DataCloneError' })
  const reply = once(worker, 'message')
  worker.postMessage([file, new Blob([copy.file, '!']), file])
  const [[received, joined, alias]] = await reply
  assert.equal(received, alias)
  assert.ok(received instanceof File)
  assert.equal(received.name, file.name)
  assert.equal(await joined.text(), '甲乙!')
  assert.deepEqual([...await blob.bytes()], [65, 255])
} finally {
  await worker.terminate()
}
'ok'
