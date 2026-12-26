const assert = require('node:assert/strict')
const { once } = require('node:events')
const { TLSSocket } = require('node:tls')

// 仅对照无数据的生命周期状态，已握手的差异由独立回环用例报告。
const socket = new TLSSocket()
const closed = once(socket, 'close')
for (const name of ['getFinished', 'getPeerFinished']) {
  const descriptor = Object.getOwnPropertyDescriptor(TLSSocket.prototype, name)
  assert.ok(descriptor.enumerable && descriptor.writable && descriptor.configurable)
  assert.equal(descriptor.value.length, 0)
}
assert.ok(socket.getFinished() === undefined && socket.getPeerFinished() === undefined)
socket.destroy()
assert.ok(socket.getFinished() === null && socket.getPeerFinished() === null)
await closed
assert.ok(socket.getFinished() === null && socket.getPeerFinished() === null)
'ok'
