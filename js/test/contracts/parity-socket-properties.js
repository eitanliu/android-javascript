const assert = require('node:assert/strict')
const { Socket } = require('node:net')
const { TLSSocket, Server } = require('node:tls')
const { Socket: DatagramSocket } = require('node:dgram')
const { Duplex } = require('node:stream')

// 不发起连接，验证原型、地址查询和套接字选项的同步行为。
assert.equal(Object.getPrototypeOf(Socket), Duplex)
assert.equal(Object.getPrototypeOf(TLSSocket), Socket)
assert.equal(Socket.prototype.setKeepAlive.length, 4)
assert.equal(Socket.prototype.setNoDelay.length, 1)
assert.ok(Object.keys(TLSSocket.prototype).includes('getProtocol'))
for (const key of ['bytesRead', 'bytesWritten', 'localPort', 'remoteAddress']) {
  const field = Object.getOwnPropertyDescriptor(Socket.prototype, key)
  assert.equal(field.enumerable, true)
  assert.equal(field.configurable, false)
  assert.equal(field.set, undefined)
}
const socket = new Socket()
// 连接交接、宿主调用和握手调度不属于公开原型。应用自定义同名字段不应改变内置行为。
for (const key of ['attach', 'option', 'touch', 'operation']) {
  assert.equal(key in Socket.prototype, false)
  assert.equal(key in TLSSocket.prototype, false)
  socket[key] = () => assert.fail(key)
}
for (const key of ['prepareHandshake', 'checkServerContext']) assert.equal(key in Server.prototype, false)
const datagram = new DatagramSocket('udp4')
try {
  for (const key of ['receive', 'setOption']) {
    assert.equal(key in DatagramSocket.prototype, false)
    datagram[key] = () => assert.fail(key)
  }
  assert.throws(() => datagram.setBroadcast(false), { code: 'EBADF' })
} finally {
  datagram.close()
}
assert.deepEqual(socket.address(), {})
assert.equal(socket.pending, true)
assert.equal(socket.setTimeout(0), socket)
assert.equal(socket.setNoDelay(), socket)
const reads = []
const options = new Proxy({ enable: false, initialDelay: 4000, interval: 2000, count: 3 }, {
  get(target, key) {
    reads.push(key)
    return target[key]
  },
})
assert.equal(socket.setKeepAlive(options), socket)
assert.deepEqual(reads, ['enable', 'initialDelay', 'interval', 'count'])
assert.throws(() => socket.setKeepAlive(true, Symbol()), TypeError)
socket.destroy()
'ok'
