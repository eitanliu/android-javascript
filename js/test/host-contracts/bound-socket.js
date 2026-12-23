const assert = require('node:assert/strict')
const net = require('node:net')
const { once } = require('node:events')
const options = { host: '127.0.0.1', port: 0 }
assert.throws(() => new net.BoundSocket({ host: 'localhost' }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => new net.BoundSocket({ ...options, port: 65536 }), { code: 'ERR_SOCKET_BAD_PORT' })
const reserved = new net.BoundSocket(options)
const address = reserved.address()
assert.ok(Number.isInteger(reserved.fd()) && reserved.fd() >= 0)
assert.equal(address.address, '127.0.0.1')
assert.equal(address.family, 'IPv4')
assert.ok(address.port > 0)
assert.equal(reserved.isPipe, false)
const server = net.createServer()
const listening = once(server, 'listening')
server.listen(reserved)
await listening
try {
  assert.deepStrictEqual(server.address(), address)
  for (const name of ['fd', 'address', 'close']) {
    assert.throws(() => reserved[name](), { code: 'ERR_SOCKET_HANDLE_ADOPTED' })
  }
} finally {
  const closed = once(server, 'close')
  server.close()
  await closed
}
const second = new net.BoundSocket(options)
second.close()
assert.throws(() => second.fd(), { code: 'ERR_SOCKET_HANDLE_ADOPTED' })
const local = new net.BoundSocket(options)
const expected = local.address()
const client = new net.Socket({ handle: local })
assert.deepStrictEqual(client.address(), expected)
assert.equal(client.pending, false)
assert.equal(client.localPort, expected.port)
assert.throws(() => local.close(), { code: 'ERR_SOCKET_HANDLE_ADOPTED' })
client.destroy()
const fourth = new net.BoundSocket(options)
const next = net.createServer()
const created = once(next, 'listening')
next.listen({ handle: fourth })
await created
assert.throws(() => fourth.address(), { code: 'ERR_SOCKET_HANDLE_ADOPTED' })
await new Promise(resolve => next.close(resolve))
'ok'
