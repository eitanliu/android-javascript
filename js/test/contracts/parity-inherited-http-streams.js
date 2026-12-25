const assert = require('node:assert/strict')
const { IncomingMessage, validateHeaderName } = require('node:http')
const http2 = require('node:http2')
const { Http2ServerRequest } = http2
const { Duplex, Transform, PassThrough, duplexPair } = require('node:stream')
const { once } = require('node:events')

// 通过两种消息构造器调用继承的流工具，输入输出全在内存中完成。
for (const Type of [IncomingMessage, Http2ServerRequest]) {
  const base = new Type.Stream()
  const ready = once(base, 'ready')
  base.emit('ready', 'ok')
  assert.deepEqual(await ready, ['ok'])
  const source = new Type.Readable({
    read() {
      this.push('ab')
      this.push(null)
    },
  })
  assert.equal(Type.isReadable(source), true)
  assert.equal(Type.isDisturbed(source), false)
  const upper = new Type.Transform({
    transform(chunk, encoding, callback) {
      callback(null, String(chunk).toUpperCase())
    },
  })
  const output = []
  const sink = new Type.Writable({
    write(chunk, encoding, callback) {
      output.push(chunk)
      callback()
    },
  })
  const finished = new Promise((resolve, reject) => {
    Type.finished(sink, error => error ? reject(error) : resolve())
  })
  await new Promise((resolve, reject) => {
    const result = Type.pipeline(source, upper, sink, error => error ? reject(error) : resolve())
    assert.equal(result, sink)
  })
  await finished
  assert.equal(Buffer.concat(output).toString(), 'AB')
  assert.equal(Type.isReadable(source), false)
  assert.equal(Type.isDisturbed(source), true)

  const pipe = Type.compose(new Type.PassThrough(), new Type.PassThrough())
  const echoed = once(pipe, 'data')
  const end = once(pipe, 'end')
  pipe.end('echo')
  assert.equal(String((await echoed)[0]), 'echo')
  await end
  const duplex = new Type.Duplex({
    read() {},
    write(chunk, encoding, callback) { callback() },
  })
  assert.equal(duplex.readable && duplex.writable, true)
  const controller = new AbortController()
  assert.equal(Type.addAbortSignal(controller.signal, duplex), duplex)
  const reason = new Error('stop')
  const aborted = once(duplex, 'error')
  controller.abort(reason)
  const [error] = await aborted
  assert.equal(error.code, 'ABORT_ERR')
  assert.equal(error.cause, reason)
  assert.equal(Type.isErrored(duplex), true)
  const closed = new Type.PassThrough()
  const failure = once(closed, 'error')
  Type.destroy(closed, reason)
  assert.equal((await failure)[0], reason)
  assert.equal(closed.destroyed, true)
}

// 用真实输入对象验证原型 compose，HTTP/2 第一次部分读取后保留后续数据。
async function upper(input) {
  const result = input.compose(async function* (source) {
    for await (const chunk of source) yield String(chunk).toUpperCase()
  })
  const chunks = []
  for await (const chunk of result) chunks.push(String(chunk))
  return chunks.join('')
}
const request = new IncomingMessage(null)
request.push('plain')
request.push(null)
assert.equal(await upper(request), 'PLAIN')
const [clientSide, serverSide] = duplexPair()
const server = http2.performServerHandshake(serverSide)
const client = http2.connect('http://unit.invalid', { createConnection: () => clientSide })
try {
  const incoming = once(server, 'stream')
  const outgoing = client.request({ ':method': 'POST', ':path': '/' })
  outgoing.end('okframe')
  const [transport, headers] = await incoming
  const framed = new Http2ServerRequest(transport, headers, {}, [])
  await once(framed, 'readable')
  assert.equal(framed.read(2).toString(), 'ok')
  assert.equal(await upper(framed), 'FRAME')
  const end = once(outgoing, 'end')
  outgoing.resume()
  transport.respond({ ':status': 204 })
  transport.end()
  await end
} finally {
  client.destroy()
  server.destroy()
}
for (const input of [
  new Duplex({ read() {}, write(chunk, encoding, callback) { callback() } }),
  new Transform({ transform(chunk, encoding, callback) { callback(null, chunk) } }),
  new PassThrough(),
]) {
  input.push('chunk')
  input.push(null)
  input.end()
  assert.equal(await upper(input), 'CHUNK')
}
assert.equal(validateHeaderName('x-example'), undefined)
assert.throws(() => validateHeaderName('not a name'), { code: 'ERR_INVALID_HTTP_TOKEN' })
'ok'
