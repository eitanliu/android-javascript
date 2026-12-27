// 只访问约定的文件。消息仅用作两个会话间的阶段通知，不提供路径或写入内容。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { once } = require('node:events')
const { threadName, parentPort } = require('node:worker_threads')

async function exchange() {
  assert.equal(threadName, 'file-peer')
  assert.deepEqual(process.argv.slice(2), ['sample.bin'])
  const initial = await io.readFile('sample.bin')
  assert.deepEqual([...initial], [0, 128, 255, 10])
  fs.writeFileSync('sample.bin', '子线程')
  const changed = once(parentPort, 'message')
  parentPort.postMessage('written')
  assert.deepEqual(await changed, ['changed'])
  assert.equal(fs.readFileSync('sample.bin', 'utf8'), '父')
  await io.appendFile('sample.bin', '子')
  parentPort.postMessage('appended')
}

exchange()
