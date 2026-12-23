const assert = require('node:assert/strict')
const net = require('node:net')
const tls = require('node:tls')
assert.equal(require('diagnostics_channel').hasSubscribers('unused'), false)
assert.equal(require('url').resolve('https://example.com/a', '/b'), 'https://example.com/b')
assert.equal(typeof net.Server, 'function')
assert.ok(new net.Server() instanceof net.Server)

for (const name of ['net', 'tls', 'http', 'https']) {
  const api = require('node:' + name)
  const event = name === 'net' ? 'connection' : name === 'tls' ? 'secureConnection' : 'request'
  const callback = () => {}
  const server = api.createServer(callback)
  assert.equal(typeof api.createServer, 'function')
  assert.equal(typeof server.listen, 'function')
  assert.ok(server instanceof api.Server)
  assert.ok(server instanceof net.Server)
  assert.equal(server instanceof tls.Server, name === 'tls' || name === 'https')
  assert.equal(server.constructor, api.Server)
  assert.equal(server.constructor.name, 'Server')
  assert.ok(api.Server() instanceof api.Server)
  assert.ok(server.listeners(event).includes(callback))
  assert.equal(server.listening, false)
  assert.equal(server.address(), null)
  assert.throws(() => server.listen(-1), { code: 'ERR_SOCKET_BAD_PORT' })
  assert.equal(await new Promise(resolve => server.close(e => resolve(e.code))), 'ERR_SERVER_NOT_RUNNING')
}
'ok'
