// 三类接收者分别建立独立的 HTTP/2 会话。流量只经过内存双工流，不解析或连接外部地址。
export async function collectHttp2Sessions(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const http2 = require('node:http2')
  const { duplexPair } = require('node:stream')
  const invalid = { code: 'ERR_HTTP2_INVALID_SESSION' }

  function events(target, mark) {
    const name = Symbol('session')
    const trace = []
    function receive(value) {
      assert.equal(this, target)
      trace.push(value)
    }
    const first = () => trace.push('first')
    const last = () => trace.push('last')
    const initial = target.getMaxListeners()
    assert.equal(target.setMaxListeners(12), target)
    assert.equal(target.getMaxListeners(), 12)
    assert.equal(target.addListener(name, receive), target)
    assert.equal(target.on(name, last), target)
    assert.equal(target.once(name, last), target)
    assert.equal(target.prependListener(name, first), target)
    assert.equal(target.prependOnceListener(name, receive), target)
    assert.equal(target.eventNames().includes(name), true)
    assert.equal(target.listenerCount(name, last), 2)
    assert.deepEqual(target.listeners(name), [receive, first, receive, last, last])
    const wrappers = target.rawListeners(name)
    assert.equal(wrappers[0].listener, receive)
    assert.equal(wrappers[4].listener, last)
    assert.equal(target.emit(name, 'item'), true)
    assert.deepEqual(trace, ['item', 'first', 'item', 'last', 'last'])
    assert.equal(target.removeListener(name, first), target)
    assert.equal(target.off(name, last), target)
    assert.deepEqual(target.listeners(name), [receive])
    assert.equal(target.removeAllListeners(name), target)
    assert.equal(target.emit(name), false)
    assert.equal(target.eventNames().includes(name), false)
    assert.throws(() => target.on(name, null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => target.setMaxListeners(-1), { code: 'ERR_OUT_OF_RANGE' })
    target.setMaxListeners(initial)
    mark('addListener', 'emit', 'on', 'once', 'prependListener', 'prependOnceListener', 'removeListener',
      'off', 'removeAllListeners', 'setMaxListeners', 'getMaxListeners', 'listeners', 'rawListeners',
      'listenerCount', 'eventNames')
  }

  async function configure(target, peer, mark) {
    assert.equal(target.connecting, false)
    assert.equal(target.closed, false)
    assert.equal(target.destroyed, false)
    assert.equal(target.alpnProtocol, 'h2c')
    assert.equal(target.encrypted, false)
    assert.equal(target.originSet, undefined)
    const socket = target.socket
    assert.equal(target.socket, socket)
    assert.equal(socket.readable, true)
    assert.equal(socket.writable, true)
    assert.throws(() => socket.write, { code: 'ERR_HTTP2_NO_SOCKET_MANIPULATION' })
    mark('socket', 'alpnProtocol', 'encrypted', 'originSet', 'connecting')
    const timeout = () => assert.fail('unexpected timeout')
    assert.equal(target.setTimeout(5000, timeout), target)
    assert.equal(target.listenerCount('timeout', timeout), 1)
    assert.equal(target.setTimeout(0, timeout), target)
    assert.equal(target.listenerCount('timeout', timeout), 0)
    assert.throws(() => target.setTimeout(-1), { code: 'ERR_OUT_OF_RANGE' })
    mark('setTimeout')
    assert.equal(target.unref(), undefined)
    assert.equal(target.ref(), undefined)
    assert.equal(target.state.localWindowSize, 65535)
    assert.throws(() => target.setLocalWindowSize(-1), { code: 'ERR_OUT_OF_RANGE' })
    assert.equal(target.setLocalWindowSize(82000), undefined)
    assert.equal(target.state.effectiveLocalWindowSize, 82000)
    assert.equal(target.state.localWindowSize, 82000)
    const previous = target.localSettings
    assert.equal(target.pendingSettingsAck, false)
    assert.equal(target.localSettings, previous)
    assert.equal(target.remoteSettings.maxFrameSize, 16384)
    assert.equal(target.remoteSettings, target.remoteSettings)
    assert.throws(() => target.settings({ maxFrameSize: 8 }), { code: 'ERR_HTTP2_INVALID_SETTING_VALUE' })
    const changed = once(peer, 'remoteSettings')
    const local = once(target, 'localSettings')
    const ack = new Promise((resolve, reject) => {
      const result = target.settings({ maxConcurrentStreams: 13 }, (error, value) => error ? reject(error) : resolve(value))
      assert.equal(result, undefined)
    })
    assert.equal(target.pendingSettingsAck, true)
    const [values, [received], [published]] = await Promise.all([ack, changed, local])
    assert.equal(values.maxConcurrentStreams, 13)
    assert.equal(values, published)
    assert.equal(target.localSettings, values)
    assert.notEqual(values, previous)
    assert.equal(received.maxConcurrentStreams, 13)
    assert.equal(peer.remoteSettings, received)
    assert.equal(target.pendingSettingsAck, false)
    assert.equal(peer.state.remoteWindowSize, 82000)
    mark('settings', 'pendingSettingsAck', 'localSettings', 'remoteSettings', 'state', 'setLocalWindowSize')
    const payload = Buffer.from('hello-h2')
    assert.throws(() => target.ping(Buffer.of(1), () => {}), { code: 'ERR_HTTP2_PING_LENGTH' })
    const incoming = once(peer, 'ping')
    const pong = new Promise((resolve, reject) => {
      assert.equal(target.ping(payload, (error, duration, data) => {
        if (error) reject(error)
        else resolve({ duration, data })
      }), true)
    })
    const [[ping], reply] = await Promise.all([incoming, pong])
    assert.deepEqual(ping, payload)
    assert.deepEqual(reply.data, payload)
    assert.ok(Number.isFinite(reply.duration) && reply.duration >= 0)
    mark('ping', 'ref', 'unref')
  }

  async function request(client, server, mark) {
    const inbound = once(server, 'stream')
    const stream = client.request({ ':path': '/session' })
    const [response, headers] = await inbound
    assert.equal(headers[':path'], '/session')
    assert.equal(stream.session, client)
    const reply = once(stream, 'response')
    const end = once(stream, 'end')
    stream.resume()
    response.resume()
    response.respond({ ':status': 204 })
    response.end()
    assert.equal((await reply)[0][':status'], 204)
    await end
    mark('request')
  }

  async function advertise(server, client, packets, mark) {
    assert.equal(server.server, undefined)
    assert.throws(() => server.origin('invalid'), { code: 'ERR_INVALID_URL' })
    assert.throws(() => server.altsvc('clear', -1), { code: 'ERR_OUT_OF_RANGE' })
    const received = once(client, 'altsvc')
    const origins = []
    client.on('origin', values => origins.push(values))
    assert.equal(server.origin('https://EXAMPLE.org:443/path'), undefined)
    assert.equal(server.altsvc('clear', 'https://EXAMPLE.org:443/path'), undefined)
    assert.deepEqual(await received, ['clear', 'https://example.org', 0])
    assert.deepEqual(origins, [])
    // 明文接收端按协议忽略 ORIGIN。直接验证服务端发送的帧内容。
    const bytes = Buffer.concat(packets)
    const advertised = []
    for (let offset = 0; offset + 9 <= bytes.length;) {
      const end = offset + 9 + bytes.readUIntBE(offset, 3)
      if (bytes[offset + 3] === 12) {
        assert.equal(bytes.readUInt32BE(offset + 5), 0)
        assert.equal(bytes.readUInt16BE(offset + 9), end - offset - 11)
        advertised.push(bytes.toString('latin1', offset + 11, end))
      }
      offset = end
    }
    assert.deepEqual(advertised, ['https://example.org'])
    mark('origin', 'altsvc')
  }

  async function close(target, peer, mark) {
    assert.throws(() => target.goaway('invalid'), { code: 'ERR_INVALID_ARG_TYPE' })
    const received = once(peer, 'goaway')
    const complete = once(target, 'close')
    const calls = []
    const id = target.type ? 2 : 1
    const reason = Buffer.from('complete')
    assert.equal(target.goaway(0, id, reason), undefined)
    assert.equal(target.close(() => calls.push('closed')), undefined)
    assert.equal(target.close(() => calls.push('duplicate')), undefined)
    assert.equal(target.closed, true)
    assert.deepEqual(await received, [0, id, reason])
    await complete
    assert.deepEqual(calls, ['closed'])
    assert.equal(target.destroyed, true)
    assert.equal(target.socket, undefined)
    assert.deepEqual(target.state, {})
    assert.equal(target.localSettings.maxConcurrentStreams, 13)
    assert.deepEqual(target.remoteSettings, {})
    assert.equal(target.destroy(), undefined)
    for (const method of ['goaway', 'setLocalWindowSize', 'ping', 'settings']) {
      assert.throws(() => target[method](), invalid)
    }
    if (!target.type) {
      assert.throws(() => target.origin(), invalid)
      assert.throws(() => target.altsvc('clear', 1), invalid)
    }
    mark('close', 'goaway', 'closed', 'destroyed')
  }

  for (const name of ['Http2Session', 'ClientHttp2Session', 'ServerHttp2Session']) {
    const serving = name === 'ServerHttp2Session'
    let mark
    for (const force of [false, true]) {
      const [input, output] = duplexPair()
      const packets = []
      if (serving && !force) input.on('data', data => packets.push(Buffer.from(data)))
      const owner = serving && force ? http2.createServer() : undefined
      const incoming = owner && once(owner, 'session')
      if (owner) owner.emit('connection', output)
      const server = owner ? (await incoming)[0] : http2.performServerHandshake(output)
      const client = http2.connect('http://objects.test', { createConnection: () => input })
      const target = serving ? server : client
      const peer = serving ? client : server
      try {
        await Promise.all([once(client, 'localSettings'), once(server, 'localSettings')])
        if (!force) {
          mark = capture('node:http2.' + name, target)
          assert.equal(target.type, serving ? http2.constants.NGHTTP2_SESSION_SERVER : http2.constants.NGHTTP2_SESSION_CLIENT)
          mark('type')
          events(target, mark)
          await configure(target, peer, mark)
          if (name === 'ClientHttp2Session') await request(client, server, mark)
          if (serving) await advertise(server, client, packets, mark)
          await close(target, peer, mark)
        } else {
          if (serving) {
            assert.equal(server.server, owner)
            mark('server')
          }
          const failure = new Error('session stopped')
          const trace = []
          peer.on('error', () => {})
          target.on('error', error => trace.push(error))
          const closed = new Promise(resolve => target.once('close', resolve))
          assert.equal(target.destroy(failure), undefined)
          assert.equal(target.destroyed, true)
          assert.equal(target.closed, false)
          await closed
          assert.equal(trace.length, 1)
          assert.equal(trace[0], failure)
          assert.equal(target.destroy(), undefined)
          mark('destroy')
        }
      } finally {
        client.destroy()
        server.destroy()
        input.destroy()
        output.destroy()
      }
    }
  }
}
