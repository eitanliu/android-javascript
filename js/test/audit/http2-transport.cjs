// 主机测试对端。两个端口分别映射 Android 客户端到这里的服务端、这里的客户端到 Android 服务端。
const assert = require('node:assert/strict')
const { once } = require('node:events')
const http2 = require('node:http2')
const { duplexPair } = require('node:stream')

const size = 128 * 1024 + 17
const path = '/exchange?flow=1'

function payload(seed) {
  const data = Buffer.alloc(size)
  for (let i = 0; i < size; i++) data[i] = i * 31 + (i >>> 8) + seed
  return data
}

function checkBytes(chunks, seed) {
  const data = Buffer.concat(chunks)
  assert.equal(data.length, size)
  assert.ok(data.equals(payload(seed)), 'HTTP/2 payload changed')
}

// 服务端只有在完整收到正向请求且反向调用通过后才回包，避免其中一端失败仍记录成功。
function serve(server, clientName, reverse) {
  const result = Promise.withResolvers()
  server.on('error', result.reject)
  server.on('sessionError', result.reject)
  server.on('stream', (stream, headers) => {
    stream.on('error', result.reject)
    async function handle() {
      assert.equal(headers[':method'], 'POST')
      assert.equal(headers[':scheme'], 'http')
      assert.equal(headers[':path'], path)
      assert.equal(headers['x-h2-client'], clientName)
      assert.equal(headers['content-length'], String(size))
      assert.equal(headers['x-h2-repeat'], 'first, second')
      const chunks = []
      stream.on('data', chunk => chunks.push(chunk))
      await once(stream, 'end')
      checkBytes(chunks, 7)
      const peer = await reverse?.()
      const closed = once(stream, 'close')
      stream.respond({
        ':status': 201,
        'content-length': String(size),
        'x-h2-server': 'node',
        'x-h2-parts': ['alpha', 'beta'],
      }, { waitForTrailers: true })
      const ready = once(stream, 'wantTrailers')
      const body = payload(131)
      stream.write(body.subarray(0, 4093))
      stream.end(body.subarray(4093))
      await ready
      stream.sendTrailers({ 'x-h2-complete': String(size) })
      await closed
      result.resolve({ received: size, sent: size, reverse: peer })
    }
    handle().catch(error => {
      result.reject(error)
      stream.destroy()
    })
  })
  return result.promise
}

async function request(authority, serverName, options) {
  const session = http2.connect(authority, options)
  try {
    await once(session, 'connect')
    const stream = session.request({
      ':method': 'POST', ':path': path,
      'Content-Length': String(size), 'x-h2-client': 'node', 'x-h2-repeat': ['first', 'second'],
    })
    session.on('error', error => stream.destroy(error))
    const events = []
    const chunks = []
    let response
    let trailers
    stream.on('response', headers => {
      response = headers
      events.push('response')
      stream.on('data', chunk => {
        if (!chunks.length) events.push('data')
        chunks.push(chunk)
      })
    })
    stream.on('trailers', headers => {
      trailers = headers
      events.push('trailers')
    })
    const end = once(stream, 'end')
    const body = payload(7)
    stream.write(body.subarray(0, 8191))
    stream.end(body.subarray(8191))
    await end
    events.push('end')
    assert.deepEqual(events, ['response', 'data', 'trailers', 'end'])
    assert.equal(response[':status'], 201)
    assert.equal(response['content-length'], String(size))
    assert.equal(response['x-h2-server'], serverName)
    assert.equal(response['x-h2-parts'], 'alpha, beta')
    assert.equal(trailers['x-h2-complete'], String(size))
    checkBytes(chunks, 131)
    return { status: response[':status'], events, received: size }
  } finally {
    session.destroy()
  }
}

// 纯 Node 基准通过内存双工流走完整的 HTTP/2 帧和流控，无需监听端口。
async function reference() {
  const [left, right] = duplexPair()
  const server = http2.createServer()
  const served = serve(server, 'node')
  try {
    server.emit('connection', left)
    const client = request('http://127.0.0.1', 'node', { createConnection: () => right })
    const [response, received] = await Promise.all([client, served])
    return { mode: 'node', response, received }
  } finally {
    left.destroy()
    right.destroy()
  }
}

async function peer(incoming, outgoing) {
  const server = http2.createServer()
  const sessions = new Set()
  server.on('session', session => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  const served = serve(server, 'android', () => request('http://127.0.0.1:' + outgoing, 'android'))
  try {
    server.listen(incoming, '127.0.0.1', () => {
      console.log(JSON.stringify({ ready: server.address().port, outgoing }))
    })
    return { mode: 'android', ...await served }
  } finally {
    for (const session of sessions) session.destroy()
    server.close()
  }
}

async function main(args) {
  if (!args.length) return reference()
  const ports = args.map(Number)
  if (ports.length !== 2 || !ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535)) {
    throw Error('Usage: node http2-transport.cjs [NODE_LISTEN_PORT ANDROID_FORWARDED_PORT]')
  }
  return peer(...ports)
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result))
  }, error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { serve, request, reference }
