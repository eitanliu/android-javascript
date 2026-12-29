const assert = require('node:assert/strict')
const { ReadStream } = require('node:tty')

// 使用双向的异步读端写入，主端留空。原生 WriteStream 本身会同步阻塞，不能在同一线程销毁。
const reader = new ReadStream(Number(process.env.TEST_PTY_SLAVE ?? 65537))
const events = []
try {
  reader.setRawMode('io')
  const closed = new Promise(resolve => reader.once('close', () => {
    events.push('close')
    resolve()
  }))
  reader.on('error', error => events.push(['error', error.code]))
  reader.write(Buffer.alloc(512 * 1024, 97), error => events.push(['first', error?.code]))
  reader.write('next', error => events.push(['second', error?.code]))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(reader.writableLength > 0)
  reader.destroy()
  await closed
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, [['first', 'ECANCELED'], ['second', 'ECANCELED'], 'close'])
  assert.equal(reader.writableLength, 0)
} finally {
  reader.destroy()
}
'ok'
