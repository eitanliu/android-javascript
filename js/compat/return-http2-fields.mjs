// 只用一对内存双工流传输协议帧。两个客户端类型各自创建独立请求，服务端按其自己的接收者取证。
export async function collectStreamFields(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { duplexPair } = require('node:stream')
  const h2 = require('node:http2')
  const [a, b] = duplexPair()
  const server = h2.performServerHandshake(a)
  const client = h2.connect('http://stream.test', { createConnection: () => b })
  const cancel = h2.constants.NGHTTP2_CANCEL

  async function open(path) {
    const inbound = once(server, 'stream')
    const request = client.request({ ':method': 'POST', ':path': path }, { waitForTrailers: true })
    const [reply, headers] = await inbound
    assert.equal(headers[':path'], path)
    return [request, reply]
  }

  function checkStart(stream, session) {
    assert.equal(stream.session, session)
    assert.ok(stream.id > 0)
    assert.equal(stream.pending, false)
    assert.equal(stream.aborted, false)
    assert.equal(stream.endAfterHeaders, false)
    assert.equal(stream.rstCode, 0)
    assert.equal(stream.bufferSize, 0)
    assert.equal(stream.sentTrailers, undefined)
    assert.equal(stream.sentInfoHeaders, undefined)
    assert.equal(stream.setTimeout(10000), stream)
    assert.equal(stream.timeout, 10000)
    assert.equal(stream.setTimeout(0), stream)
    assert.equal(stream.timeout, 0)
    assert.equal(stream.priority({ weight: 32 }), undefined)
    assert.equal(stream.state.state, h2.constants.NGHTTP2_STREAM_STATE_OPEN)
    assert.equal(stream.state.localClose, 0)
    assert.equal(stream.state.remoteClose, 0)
    assert.equal(stream.state.weight, 16)
    assert.ok(stream.state.localWindowSize > 0)
  }

  async function push(reply) {
    assert.equal(reply.pushAllowed, true)
    const promised = once(client, 'stream')
    const sent = await new Promise((resolve, reject) => {
      reply.pushStream({ ':path': '/promised' }, (error, stream) => error ? reject(error) : resolve(stream))
    })
    const [received, headers] = await promised
    assert.equal(sent.id, received.id)
    assert.equal(sent.id % 2, 0)
    assert.equal(headers[':path'], '/promised')
    const data = []
    const end = once(received, 'end')
    received.on('data', chunk => data.push(chunk))
    sent.respond({ ':status': 200 })
    sent.end('pushed')
    await end
    assert.equal(Buffer.concat(data).toString(), 'pushed')
  }

  async function exchange(request, reply) {
    checkStart(request, client)
    checkStart(reply, server)
    assert.equal(request.id, reply.id)
    assert.equal(request.sentHeaders[':method'], 'POST')
    assert.equal(reply.headersSent, false)
    assert.equal(reply.sentHeaders, undefined)
    await push(reply)
    const info = once(request, 'headers')
    const final = once(request, 'response')
    const responseTrailers = once(request, 'trailers')
    const requestTrailers = once(reply, 'trailers')
    const input = []
    const output = []
    const endings = Promise.all([once(request, 'end'), once(reply, 'end')])
    request.on('data', part => output.push(part))
    reply.on('data', part => input.push(part))
    reply.additionalHeaders({ ':status': 103, 'x-hint': 'early' })
    assert.equal(reply.headersSent, false)
    assert.equal(reply.sentInfoHeaders[0][':status'], 103)
    assert.equal((await info)[0]['x-hint'], 'early')
    reply.respond({ ':status': 201 }, { waitForTrailers: true })
    assert.equal(reply.headersSent, true)
    assert.equal(reply.sentHeaders[':status'], 201)
    const requestReady = once(request, 'wantTrailers')
    const replyReady = once(reply, 'wantTrailers')
    request.end('question')
    reply.end('answer')
    await Promise.all([requestReady, replyReady])
    assert.equal(request.sendTrailers({ 'x-from': 'client' }), undefined)
    assert.equal(reply.sendTrailers({ 'x-from': 'server' }), undefined)
    assert.equal((await final)[0][':status'], 201)
    assert.equal((await requestTrailers)[0]['x-from'], 'client')
    assert.equal((await responseTrailers)[0]['x-from'], 'server')
    await endings
    assert.equal(request.sentTrailers['x-from'], 'client')
    assert.equal(reply.sentTrailers['x-from'], 'server')
    assert.equal(Buffer.concat(input).toString(), 'question')
    assert.equal(Buffer.concat(output).toString(), 'answer')
  }

  async function reset(index, fromServer) {
    const pair = await open('/cancel/' + index)
    const done = Promise.all(pair.map(stream => once(stream, 'close')))
    const initiating = pair[fromServer ? 1 : 0]
    assert.equal(initiating.close(cancel), undefined)
    await done
    for (const stream of pair) {
      assert.equal(stream.rstCode, cancel)
      assert.equal(stream.aborted, true)
      assert.equal(stream.closed, true)
    }
  }

  try {
    const fields = ['id', 'session', 'pending', 'aborted', 'rstCode', 'endAfterHeaders', 'state', 'bufferSize',
      'sentHeaders', 'sentInfoHeaders', 'sentTrailers', 'priority', 'setTimeout', 'sendTrailers', 'close']
    for (const [index, name] of ['Http2Stream', 'ClientHttp2Stream', 'ServerHttp2Stream'].entries()) {
      const [request, reply] = await open('/exchange/' + index)
      const fromServer = name === 'ServerHttp2Stream'
      const mark = capture('node:http2.' + name, fromServer ? reply : request)
      await exchange(request, reply)
      await reset(index, fromServer)
      mark(...fields)
      if (fromServer) mark('headersSent', 'pushAllowed', 'pushStream', 'additionalHeaders', 'respond', 'end')
    }
  } finally {
    client.destroy()
    server.destroy()
    a.destroy()
    b.destroy()
  }
}

// 单独使用测试目录或内存卷。路径响应由流关闭文件，借用的数字描述符在响应结束后仍可读取。
export async function collectFileResponses(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const fs = require('node:fs/promises')
  const h2 = require('node:http2')
  const path = 'http2-return-body.bin'
  const bytes = Buffer.from([0, 1, 128, 255, 41, 42])
  await fs.writeFile(path, bytes)
  const handle = await fs.open(path, 'r')
  const [a, b] = require('node:stream').duplexPair()
  const server = h2.performServerHandshake(a)
  const client = h2.connect('http://files.test', { createConnection: () => b })
  let mark
  try {
    for (const method of ['respondWithFD', 'respondWithFile']) {
      const inbound = once(server, 'stream')
      const request = client.request({ ':path': '/' + method })
      const [reply] = await inbound
      const parts = []
      const response = once(request, 'response')
      const ended = once(request, 'end')
      request.on('data', part => parts.push(part))
      mark ??= capture('node:http2.ServerHttp2Stream', reply)
      const source = method === 'respondWithFD' ? handle.fd : path
      assert.equal(reply[method](source, { 'x-from': method }, { offset: 1, length: 4 }), undefined)
      assert.equal((await response)[0]['x-from'], method)
      await ended
      assert.deepEqual(Buffer.concat(parts), bytes.subarray(1, 5))
      assert.equal((await handle.stat()).size, bytes.length)
      mark(method)
    }
  } finally {
    client.destroy()
    server.destroy()
    await handle.close()
    await fs.unlink(path)
  }
}
