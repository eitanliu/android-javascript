// 比较可观察的恢复行为。只在当前测试会话传递凭据，不记录会话内容。
module.exports = async function resume(port, version, options = {}) {
  const tls = require('node:tls')
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const settings = { host: '127.0.0.1', port, minVersion: version, maxVersion: version, ...options }
  const trace = []
  let saved
  let initial
  let latest
  for (const mode of ['first', 'early', 'option', 'method', 'damaged', 'fresh', 'late']) {
    const connection = { ...settings }
    if (mode === 'early') connection.session = initial
    if (mode === 'late') connection.session = latest
    if (mode === 'option') connection.session = Buffer.from(saved)
    if (mode === 'damaged') {
      connection.session = Buffer.from(saved)
      connection.session[0] ^= 1
    }
    const socket = tls.connect(connection)
    const order = []
    const received = []
    socket.once('secureConnect', () => {
      order.push('secure')
      trace.push(socket.isSessionReused())
      const first = socket.getSession()
      assert.ok(Buffer.isBuffer(first) && first.length > 0)
      if (mode === 'first') initial = Buffer.from(first)
      if (mode === 'option') assert.deepStrictEqual(first, saved)
      const other = socket.getSession()
      first[0] ^= 1
      assert.deepStrictEqual(socket.getSession(), other)
    })
    if (mode !== 'fresh') {
      socket.on('session', value => {
        assert.ok(Buffer.isBuffer(value))
        assert.deepStrictEqual(value, socket.getSession())
        order.push('session')
        if (mode === 'first') saved = Buffer.from(value)
      })
    }
    if (mode === 'method') assert.equal(socket.setSession(saved.toString('latin1')), undefined)
    const finished = once(socket, 'close')
    socket.on('data', chunk => {
      if (mode === 'fresh') latest = socket.getSession()
      received.push(chunk)
      order.push('data')
    })
    await finished
    assert.equal(order[0], 'secure')
    assert.equal(Buffer.concat(received).toString(), 'ok')
    if (mode === 'first') {
      assert.ok(order.includes('session'))
      assert.ok(order.indexOf('session') < order.indexOf('data'))
      assert.equal(initial.equals(saved), version === 'TLSv1.2')
    }
    assert.equal(socket.getSession(), null)
  }
  assert.deepStrictEqual(trace, [false, version === 'TLSv1.2', true, true, false, false, true])
  return trace
}

// 服务端第 2 次握手后轮换。旧凭据失效时，客户端需要退回完整握手并收到新凭据。
module.exports.followRotation = async function followRotation(port, version, options = {}) {
  const tls = require('node:tls')
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const states = []
  let session
  for (let index = 0; index < 4; index++) {
    const socket = tls.connect({ host: '127.0.0.1', port, minVersion: version, maxVersion: version, session, ...options })
    const closed = once(socket, 'close')
    const previous = session
    socket.on('secureConnect', () => states.push(socket.isSessionReused()))
    socket.on('session', value => { session = Buffer.from(value) })
    let body = ''
    socket.on('data', data => { body += data.toString() })
    await closed
    assert.equal(body, 'ok')
    assert.ok(Buffer.isBuffer(session))
    if (index === 2) assert.ok(!previous.equals(session))
  }
  return states
}
