// 两端共用。比较响应事件、原套接字所有权和完整字节串，不依赖 TCP 分包方式。
async function exchangeHttpUpgrade(require, port, mode, entry = 'net.connect') {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const http = require('node:http')
  const net = require('node:net')
  const connect = mode.startsWith('connect')
  const ignored = mode.endsWith('ignored')
  const path = connect ? '127.0.0.1:' + port : '/switch'
  const trace = []
  let socket
  function createConnection() {
    const host = '127.0.0.1'
    if (dial) socket = dial({ host, port })
    else if (entry === 'net.createConnection') socket = net.createConnection(port, host)
    else if (entry === 'net.Socket.prototype.connect') socket = new net.Socket().connect({ host, port })
    else if (entry === 'net.Stream.prototype.connect') socket = new net.Stream().connect(port, host)
    else {
      assert.equal(entry, 'net.connect')
      socket = net.connect(port, host)
    }
    assert.ok(socket instanceof net.Socket)
    socket.once('agentRemove', () => trace.push('removed'))
    return socket
  }
  const agent = mode === 'agent' || mode === 'connect-refused' ? new http.Agent() : undefined
  const dial = mode === 'agent' ? agent.createConnection.bind(agent) : undefined
  if (agent) agent.createConnection = createConnection
  const request = http.request({
    host: '127.0.0.1', port, path,
    method: connect ? 'CONNECT' : 'GET',
    headers: connect ? {} : { Connection: 'Upgrade', Upgrade: 'example' },
    ...(agent ? { agent } : { createConnection }),
  })
  try {
    assert.equal(request.setNoDelay(true), undefined)
    assert.equal(request.setSocketKeepAlive(true, 1000), undefined)
    const closed = once(request, 'close')
    request.on('information', () => trace.push('information'))
    request.on('response', () => trace.push('response'))
    let handoff
    const event = connect ? 'connect' : 'upgrade'
    assert.equal(request.path, path)
    if (!ignored) {
      request.once(event, (response, stream, head) => {
        trace.push(event)
        handoff = { response, stream, head, flowing: stream.readableFlowing }
      })
    }
    request.end()
    await closed
    // 数字地址不进入自动选择分支，即使已经完成连接也不创建尝试列表。
    assert.equal(Object.hasOwn(socket, 'autoSelectFamilyAttemptedAddresses'), false)
    assert.ok(request.closed && request.destroyed)
    assert.equal(request.res.statusCode, !connect ? 101 : mode === 'connect-refused' ? 403 : 200)
    if (!connect) assert.equal(request.res.headers.upgrade, 'example')
    else if (mode === 'connect-refused') assert.equal(request.res.headers['content-length'], '4')
    else assert.equal(request.res.headers['x-local'], 'same')
    assert.ok(request.res.upgrade && request.res.complete)
    if (ignored) {
      assert.deepEqual(trace, [])
      assert.ok(socket.destroyed)
      assert.equal(request.upgradeOrConnect, false)
    } else {
      assert.deepEqual(trace, ['removed', event])
      assert.equal(handoff.stream, socket)
      assert.equal(handoff.response, request.res)
      assert.equal(handoff.response.socket, socket)
      assert.equal(handoff.flowing, null)
      assert.ok(request.upgradeOrConnect && Buffer.isBuffer(handoff.head))
      const prefix = mode === 'agent' ? Buffer.alloc(0) : Buffer.of(0, 255, 42, 10)
      assert.deepEqual(handoff.head, prefix.subarray(0, handoff.head.length))
      // TCP 可拆分首包，余下部分应从移交后的流读取，不得丢失或重复。
      agent?.destroy()
      assert.equal(socket.destroyed, false)
      const chunks = [handoff.head]
      const ended = once(socket, 'end')
      socket.on('data', chunk => chunks.push(chunk))
      socket.write('ping\n')
      await ended
      assert.deepEqual(Buffer.concat(chunks), Buffer.concat([prefix, Buffer.from('pong')]))
    }
    return { mode, status: request.res.statusCode, trace, transferred: request.upgradeOrConnect }
  } finally {
    socket?.destroy()
    agent?.destroy()
  }
}
