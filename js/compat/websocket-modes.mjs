import { verifyHybridDispatch } from './hybrid-dispatch.mjs'

// 原生参考端由 HTTP upgrade 事件接收连接。只处理本样本的三个短帧，逐帧检查掩码与发送顺序。
async function serve(require, assert) {
  const { createServer } = require('node:http')
  const { createHash } = require('node:crypto')
  const { once } = require('node:events')
  const server = createServer()
  const peer = Promise.withResolvers()
  let accepted
  server.on('upgrade', (request, socket, head) => {
    if (accepted) return socket.destroy()
    accepted = socket
    let pending = Buffer.alloc(0)
    let index = 0
    const expected = [[1, Buffer.from('你好')], [2, Buffer.from([0, 255, 42])], [8, Buffer.from([3, 232, 100, 111, 110, 101])]]
    function consume(data) {
      try {
        pending = Buffer.concat([pending, data])
        while (pending.length >= 2) {
          const [opcode, expectedData] = expected[index]
          assert.equal(pending[0], 0x80 | opcode)
          assert.equal(pending[1], 0x80 | expectedData.length)
          if (pending.length < 6 + expectedData.length) return
          const payload = pending.subarray(6, 6 + expectedData.length)
          for (let i = 0; i < payload.length; i++) payload[i] ^= pending[2 + (i % 4)]
          assert.deepEqual(payload, expectedData)
          const echo = Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload])
          pending = pending.subarray(6 + payload.length)
          index++
          if (opcode === 8) {
            socket.end(echo, peer.resolve)
            return
          }
          socket.write(echo)
        }
      } catch (error) {
        peer.reject(error)
      }
    }
    socket.on('error', peer.reject)
    socket.once('close', () => {
      if (index !== expected.length) peer.reject(Error('Incomplete WebSocket exchange'))
    })
    try {
      assert.equal(request.method, 'GET')
      assert.equal(request.url, '/echo')
      assert.equal(request.headers.upgrade.toLowerCase(), 'websocket')
      assert.equal(request.headers['sec-websocket-protocol'], 'echo')
      const key = request.headers['sec-websocket-key']
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: echo\r\n\r\n')
      socket.on('data', consume)
      consume(head)
    } catch (error) {
      peer.reject(error)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'ws://127.0.0.1:' + server.address().port,
    verified: peer.promise,
    async stop() {
      accepted?.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

// 两端运行相同的客户端。动态端口只用于构造和核对目标地址，不进入跨端比较结果。
async function exchange(require, origin, startPeer, globalEntry) {
  const assert = require('node:assert/strict')
  const peer = origin === undefined ? await startPeer(require, assert) : undefined
  const url = (origin ?? peer.origin) + '/echo'
  try {
    const completed = new Promise((resolve, reject) => {
      const socket = globalEntry ? new globalThis.WebSocket(url, 'echo') : new (require('node:http').WebSocket)(url, 'echo')
      if (!globalEntry) verifyHybridDispatch(assert, socket, require('node:http').WebSocket)
      if (globalEntry) {
        assert.equal(socket[Symbol.toStringTag], 'WebSocket')
        for (const [index, key] of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].entries()) {
          assert.equal(globalThis.WebSocket[key], index)
          assert.equal(socket[key], index)
        }
      }
      assert.equal(socket.url, url)
      const { inspect } = require('node:util')
      assert.equal(socket[inspect.custom](-1, {}, inspect), 'WebSocket')
      assert.equal(socket[inspect.custom](2, {}, inspect), 'WebSocket {}')
      assert.equal(socket.readyState, socket.CONNECTING)
      assert.throws(() => socket.send('early'), { name: 'InvalidStateError', code: 11 })
      assert.throws(() => socket.close(1001), { name: 'InvalidAccessError', code: 15 })
      assert.throws(() => socket.close(1000, '界'.repeat(42)), { name: 'SyntaxError', code: 12 })
      // 手工事件只检查当前对象的监听器与属性，不把它当作网络故障。
      const local = []
      function collect(event) {
        local.push([event.type, event.target === socket, event.currentTarget === socket])
      }
      socket.addEventListener('probe', collect)
      assert.equal(socket.dispatchEvent(new Event('probe')), true)
      socket.removeEventListener('probe', collect)
      socket.dispatchEvent(new Event('probe'))
      socket.onerror = collect
      assert.equal(socket.onerror, collect)
      socket.dispatchEvent(new Event('error'))
      assert.deepEqual(local, [['probe', true, true], ['error', true, true]])
      socket.onerror = null
      assert.equal(socket.onerror, null)
      assert.equal(socket.binaryType, 'blob')
      socket.binaryType = 'arraybuffer'
      assert.equal(socket.binaryType, 'arraybuffer')
      const states = [socket.readyState]
      const messages = []
      const buffered = [socket.bufferedAmount]
      socket.onerror = () => reject(Error('WebSocket loopback failed'))
      socket.onopen = () => {
        states.push(socket.readyState)
        socket.send('你好')
        socket.send(new Uint8Array([0, 255, 42]))
        buffered.push(socket.bufferedAmount)
      }
      socket.onmessage = event => {
        const value = event.data
        messages.push(typeof value === 'string' ? value : Array.from(new Uint8Array(value)))
        if (messages.length === 2) {
          socket.close(1000, 'done')
          states.push(socket.readyState)
        }
      }
      socket.onclose = event => {
        states.push(socket.readyState)
        buffered.push(socket.bufferedAmount)
        resolve({
          states, buffered, messages, protocol: socket.protocol, extensions: socket.extensions,
          close: [event.code, event.reason, event.wasClean],
        })
      }
      for (const name of ['onopen', 'onmessage', 'onclose']) assert.equal(typeof socket[name], 'function')
    })
    const [result] = await Promise.all([completed, peer?.verified])
    assert.deepEqual(result.states, [0, 1, 2, 3])
    assert.deepEqual(result.buffered, [0, 9, 0])
    assert.deepEqual(result.messages, ['你好', [0, 255, 42]])
    assert.equal(result.protocol, 'echo')
    assert.equal(result.extensions, '')
    assert.deepEqual(result.close, [1000, 'done', true])
    return result
  } finally {
    await peer?.stop()
  }
}

export function webSocketModeCases() {
  const verificationTypes = {
    'node:http.WebSocket': 'constructor',
    'node:http.WebSocket.prototype[Symbol.for("nodejs.internal.kHybridDispatch")]': 'event',
    'node:http.WebSocket.prototype[Symbol.for("nodejs.util.inspect.custom")]': 'call',
  }
  for (const name of ['readyState', 'bufferedAmount', 'url', 'extensions', 'protocol', 'binaryType']) {
    verificationTypes['node:http.WebSocket.prototype.' + name] = 'getter'
  }
  for (const name of ['send', 'close']) verificationTypes['node:http.WebSocket.prototype.' + name] = 'call'
  for (const name of ['onopen', 'onmessage', 'onclose', 'onerror', 'addEventListener', 'dispatchEvent', 'removeEventListener']) {
    verificationTypes['node:http.WebSocket.prototype.' + name] = 'event'
  }
  // 全局入口独立建连并检查常量。onerror 只验证属性读写和本地派发，不声称回环出现了网络故障。
  const globalVerificationTypes = {
    'global.WebSocket.prototype[Symbol.for("nodejs.util.inspect.custom")]': 'call',
    'global.WebSocket.prototype[Symbol.toStringTag]': 'value',
    'global.WebSocket.prototype.binaryType': 'setter',
    'global.WebSocket.prototype.onerror': 'setter',
  }
  for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
    globalVerificationTypes['global.WebSocket.' + key] = 'value'
    globalVerificationTypes['global.WebSocket.prototype.' + key] = 'value'
  }
  for (const key of ['readyState', 'bufferedAmount', 'url', 'extensions', 'protocol']) {
    globalVerificationTypes['global.WebSocket.prototype.' + key] = 'getter'
  }
  for (const key of ['send', 'close']) globalVerificationTypes['global.WebSocket.prototype.' + key] = 'call'
  for (const key of ['onopen', 'onmessage', 'onclose', 'addEventListener', 'dispatchEvent', 'removeEventListener']) {
    globalVerificationTypes['global.WebSocket.prototype.' + key] = 'event'
  }
  return [false, true].map(globalEntry => {
    const id = globalEntry ? 'behavior/global-websocket-loopback' : 'behavior/websocket-loopback'
    const types = globalEntry ? { 'global.WebSocket': 'constructor' } : verificationTypes
    const verifiedApis = Object.keys(types)
    const apis = globalEntry ? [...verifiedApis, ...Object.keys(globalVerificationTypes)] : verifiedApis
    return {
      id, filename: id + '.cjs', category: 'behavior', mode: 'websocket-loopback',
      modules: [globalEntry ? 'global' : 'node:http'], apis, verifiedApis, verificationTypes: types,
      ...(globalEntry ? { globalVerificationTypes } : {}),
      source: verifyHybridDispatch.toString() + '\nreturn await (' + exchange.toString() + ')(require, ' +
        'typeof webSocketFixtureOrigin === "string" ? webSocketFixtureOrigin : undefined, ' +
        serve.toString() + ', ' + globalEntry + ')',
    }
  })
}
