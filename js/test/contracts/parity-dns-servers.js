const assert = require('node:assert/strict')
const dns = require('node:dns')
const promises = require('node:dns/promises')
const original = dns.getServers()
const prior = promises.getServers()
const separate = new dns.Resolver()
try {
  const servers = ['192.0.2.1:53', '[2001:0db8::1]:5353', '192.0.2.1']
  assert.equal(dns.setServers(servers), undefined)
  assert.deepStrictEqual(dns.getServers(), ['192.0.2.1', '[2001:db8::1]:5353'])
  assert.deepStrictEqual(promises.getServers(), prior)
  assert.equal(dns.promises, promises)
  dns.setServers(servers)
  assert.deepStrictEqual(promises.getServers(), dns.getServers())
  promises.setServers(['192.0.2.55:8053'])
  assert.deepStrictEqual(promises.getServers(), ['192.0.2.55:8053'])
  assert.equal(dns.getServers()[0], '192.0.2.1')
  assert.deepStrictEqual(separate.getServers(), original)
  const resolver = new promises.Resolver()
  resolver.setServers(['[::1]:53', '192.0.2.3:0'])
  const list = resolver.getServers()
  list.length = 0
  assert.deepStrictEqual(resolver.getServers(), ['::1', '192.0.2.3'])
  assert.throws(() => resolver.setServers(['not-a-server']), { code: 'ERR_INVALID_IP_ADDRESS' })
  assert.throws(() => resolver.setServers(['127.0.0.1:65536']), { code: 'ERR_SOCKET_BAD_PORT' })
  assert.throws(() => resolver.setServers([42]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepStrictEqual(resolver.getServers(), ['::1', '192.0.2.3'])
  resolver.setServers([])
  assert.deepStrictEqual(resolver.getServers(), [])
} finally {
  dns.setServers(original)
  promises.setServers(prior)
}
'ok'
