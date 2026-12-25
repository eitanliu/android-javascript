const assert = require('node:assert/strict')
const { Socket } = require('node:net')
const { TLSSocket } = require('node:tls')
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
assert.deepEqual(socket.address(), {})
assert.equal(socket.pending, true)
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
