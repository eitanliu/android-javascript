const assert = require('node:assert/strict')
const tls = require('node:tls')
const { once } = require('node:events')

// 客户端只使用原生 TLS 会话。服务端在第 2 和第 4 次握手之后切换标识，客户端独立核对恢复状态。
module.exports = async function verifyRotation(port, ca, version, https, servername) {
  const states = []
  async function connect(session) {
    const socket = tls.connect({
      ca, session, servername, host: '127.0.0.1', port, minVersion: version, maxVersion: version,
    })
    socket.setTimeout(5000, () => socket.destroy(Error('Ticket rotation timed out')))
    let ticket
    let reply = ''
    socket.on('session', value => { ticket = value })
    socket.once('secureConnect', () => {
      states.push(socket.isSessionReused())
      socket.write(https ? 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' : 'request')
    })
    socket.on('data', data => { reply += data.toString() })
    await once(socket, 'close')
    assert.equal(https ? reply.split('\r\n\r\n')[1] : reply, 'ok')
    return ticket
  }
  const first = await connect()
  assert.ok(Buffer.isBuffer(first))
  await connect(first)
  const second = await connect(first)
  assert.ok(Buffer.isBuffer(second))
  await connect(second)
  await connect(first)
  await connect(second)
  assert.deepStrictEqual(states, [false, true, false, true, true, false])
  return states
}
