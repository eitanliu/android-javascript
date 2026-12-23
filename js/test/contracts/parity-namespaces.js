const assert = require('node:assert/strict')
const constants = require('node:constants')
const os = require('node:os')
assert.equal(os.constants.UV_UDP_REUSEADDR, 4)
for (const name of ['RTLD_GLOBAL', 'RTLD_LAZY', 'RTLD_LOCAL', 'RTLD_NOW']) {
  assert.equal(os.constants.dlopen[name], constants[name])
}
for (const name of ['UV_DIRENT_FILE', 'UV_DIRENT_LINK', 'UV_FS_O_FILEMAP']) {
  assert.equal(require('node:fs').constants[name], constants[name])
}
const zlib = require('node:zlib')
for (const [key, code] of [['Z_MEM_ERROR', -4], ['Z_VERSION_ERROR', -6]]) {
  assert.equal(zlib.codes[key], code)
  assert.equal(zlib.codes[code], key)
}
assert.equal(Object.isFrozen(zlib.codes), true)
const crypto = require('node:crypto')
assert.equal(crypto.constants.defaultCipherList, require('node:tls').DEFAULT_CIPHERS)
assert.equal(crypto.subtle, crypto.webcrypto.subtle)
const https = require('node:https')
assert.equal(https.globalAgent.maxCachedSessions, 100)
assert.equal(new https.Agent({ maxCachedSessions: 0 }).maxCachedSessions, 0)
assert.equal(new https.Agent({ maxCachedSessions: 7 }).maxCachedSessions, 7)
for (const name of ['ipv6', 'tls_alpn', 'tls_sni', 'tls_ocsp', 'tls', 'openssl_is_boringssl', 'cached_builtins', 'quic']) {
  assert.equal(typeof process.features[name], 'boolean')
}
for (const api of [require('node:http'), require('node:https')]) {
  const agent = new api.Agent({ timeout: 10000, agentKeepAliveTimeoutBuffer: 500 })
  assert.equal(agent.agentKeepAliveTimeoutBuffer, 500)
  assert.equal(new api.Agent().agentKeepAliveTimeoutBuffer, 1000)
  assert.equal(new api.Agent({ agentKeepAliveTimeoutBuffer: -1 }).agentKeepAliveTimeoutBuffer, 1000)
  assert.equal(agent.totalSocketCount, 0)
  assert.equal(agent.requests, agent.requests)
  assert.equal(Object.getPrototypeOf(agent.requests), null)
  const socket = new (require('node:net').Socket)()
  try {
    const headers = { 'keep-alive': 'timeout=3, max=20' }
    socket._httpMessage = { res: { headers } }
    assert.equal(agent.keepSocketAlive(socket), true)
    assert.equal(socket.timeout, 2500)
    headers['keep-alive'] = 'timeout=0'
    assert.equal(agent.keepSocketAlive(socket), false)
  } finally {
    socket.destroy()
    agent.destroy()
  }
}
'ok'
