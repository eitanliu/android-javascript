const assert = require('node:assert/strict')
const { once } = require('node:events')
const { duplexPair } = require('node:stream')
const h2 = require('node:http2')

function sessionPair(clientOptions = {}) {
  const [clientWire, serverWire] = duplexPair()
  const server = h2.performServerHandshake(serverWire, { settings: { initialWindowSize: 4096 } })
  const client = h2.connect('http://unit.invalid', { ...clientOptions, createConnection: () => clientWire })
  return { client, server }
}

function ping(session) {
  return new Promise((resolve, reject) => {
    session.ping(error => error ? reject(error) : resolve())
  })
}

// 对端未读时不得用本地缓存容量替代协议的初始窗口；另一条流仍应独立完成。
const { client, server } = sessionPair()
try {
  await once(client, 'remoteSettings')
  assert.equal(client.remoteSettings.initialWindowSize, 4096)
  const open = once(server, 'stream')
  const upload = client.request({ ':method': 'POST' })
  const writes = []
  upload.write(Buffer.alloc(131072, 65), error => writes.push(error?.code))
  const [held] = await open
  const next = once(server, 'stream')
  const another = client.request({ ':path': '/other' })
  const data = []
  another.on('data', chunk => data.push(chunk))
  const done = once(another, 'end')
  const [independent] = await next
  independent.end('ok')
  await done
  assert.equal(Buffer.concat(data).toString(), 'ok')
  await ping(client)
  assert.equal(held.readableLength, 4096)
  assert.equal(held.state.localWindowSize, 0)
  assert.deepEqual(writes, [])
  const closed = once(upload, 'close')
  const reset = once(held, 'close')
  upload.close(h2.constants.NGHTTP2_CANCEL)
  await Promise.all([closed, reset])
  assert.equal(held.rstCode, h2.constants.NGHTTP2_CANCEL)
  assert.deepEqual(writes, [undefined])

  // AbortSignal 中断应保留原始原因，并向被窗口阻塞的写回调传递同一个错误。
  const controller = new AbortController()
  const pending = once(server, 'stream')
  const interrupted = client.request({ ':method': 'POST' }, { signal: controller.signal })
  const reason = new Error('cancelled by caller')
  const failure = once(interrupted, 'error')
  const callback = new Promise(resolve => interrupted.write(Buffer.alloc(131072), resolve))
  const [remote] = await pending
  const stopped = once(remote, 'close')
  controller.abort(reason)
  const [error] = await failure
  assert.equal(error.code, 'ABORT_ERR')
  assert.equal(error.cause, reason)
  assert.equal(await callback, error)
  await stopped
  assert.equal(remote.rstCode, h2.constants.NGHTTP2_CANCEL)
  await ping(client)

  // read(n) 的 n 大于初始窗口时仍须完整交付；仅在最后一次读取返回不足 n 的块。
  const largeRead = once(server, 'stream')
  const writer = client.request({ ':method': 'POST' })
  const payload = Buffer.alloc(81000, 90)
  writer.end(payload)
  const [input] = await largeRead
  const chunks = []
  const complete = once(input, 'end')
  input.on('readable', () => {
    let chunk
    while ((chunk = input.read(34000)) !== null) chunks.push(chunk)
  })
  await complete
  assert.deepEqual(chunks.map(chunk => chunk.length), [34000, 34000, 13000])
  assert.deepEqual(Buffer.concat(chunks), payload)
  const drained = once(writer, 'end')
  writer.resume()
  input.end('received')
  await drained

  // 连接专用字段、未知伪头和大小写不同的单值字段在本地同步拒绝，不能损坏后续请求。
  for (const headers of [{ connection: 'close' }, { 'http2-settings': 'value' }, { te: 'gzip' }]) {
    assert.throws(() => client.request(headers), { name: 'TypeError', code: 'ERR_HTTP2_INVALID_CONNECTION_HEADERS' })
  }
  for (const headers of [{ location: ['one', 'two'] }, { 'Content-Type': 'text/plain', 'content-type': 'text/html' }]) {
    assert.throws(() => client.request(headers), { name: 'TypeError', code: 'ERR_HTTP2_HEADER_SINGLE_VALUE' })
  }
  assert.throws(() => client.request({ ':unsupported': 'value' }), { code: 'ERR_HTTP2_INVALID_PSEUDOHEADER' })
  const received = once(server, 'stream')
  const valid = client.request({ te: 'trailers', 'X-Value': 'a', 'x-value': 'b' })
  valid.resume()
  const ending = once(valid, 'end')
  const [response, headers] = await received
  assert.equal(headers['x-value'], 'a, b')
  response.end('accepted')
  await ending

  // 非零复位只终止该请求，回调收到协议错误码，连接仍可使用。
  const failing = once(server, 'stream')
  const rejected = client.request({ ':path': '/reset' })
  const rejectedError = once(rejected, 'error')
  const [bad] = await failing
  const resetError = once(bad, 'error')
  bad.close(h2.constants.NGHTTP2_PROTOCOL_ERROR)
  for (const [error] of await Promise.all([resetError, rejectedError])) {
    assert.equal(error.code, 'ERR_HTTP2_STREAM_ERROR')
    assert.equal(error.message, 'Stream closed with error code NGHTTP2_PROTOCOL_ERROR')
  }
  assert.equal(rejected.rstCode, h2.constants.NGHTTP2_PROTOCOL_ERROR)
  assert.equal(rejected.session, undefined)

  // 正常 close 不能截断已交给 end 的大响应，即使最初的窗口只能发出其中一小部分。
  const finalStream = once(server, 'stream')
  const download = client.request({ ':path': '/final' })
  const pieces = []
  download.on('data', chunk => pieces.push(chunk))
  const finished = once(download, 'end')
  const [outbound] = await finalStream
  assert.throws(() => outbound.close(-1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => outbound.close(0, 1), { code: 'ERR_INVALID_ARG_TYPE' })
  const body = Buffer.alloc(150003, 87)
  outbound.respond({ ':status': 200, 'content-length': body.length })
  outbound.end(body)
  outbound.close()
  assert.equal(outbound.closed, true)
  await finished
  assert.deepEqual(Buffer.concat(pieces), body)
  assert.equal(download.rstCode, h2.constants.NGHTTP2_NO_ERROR)
} finally {
  client.destroy()
  server.destroy()
}
'ok'
