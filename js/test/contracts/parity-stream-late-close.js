const assert = require('node:assert/strict')
const http2 = require('node:http2')
const { once } = require('node:events')
const { duplexPair, finished } = require('node:stream')

// 在内存中完成帧交换后才开始迭代。读取缓存中的末块不能抹掉订阅时已经确定的提前关闭。
const [a, b] = duplexPair()
const server = http2.performServerHandshake(a)
const client = http2.connect('http://objects.test', { createConnection: () => b })
try {
  const ready = once(server, 'stream')
  const input = client.request({ ':method': 'POST', ':path': '/buffered' })
  const [reply] = await ready
  const response = once(input, 'response')
  reply.respond({ ':status': 200 })
  await response
  const closed = once(reply, 'close')
  input.setEncoding('utf8')
  reply.resume()
  input.end()
  reply.end('data')
  await closed
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(input.closed, true)
  assert.equal(input.readableEnded, false)
  assert.equal(input.readableLength, 4)

  let cancelled = false
  const count = input.listenerCount('error')
  const cancel = finished(input, { writable: false }, () => {
    cancelled = true
  })
  cancel()
  assert.equal(input.listenerCount('error'), count)
  const iterator = input.iterator()
  assert.deepEqual(await iterator.next(), { value: 'data', done: false })
  await assert.rejects(iterator.next(), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
  assert.equal(cancelled, false)
} finally {
  client.destroy()
  server.destroy()
  a.destroy()
  b.destroy()
}
'ok'
