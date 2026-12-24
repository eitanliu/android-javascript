const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const original = http.globalAgent
const secure = https.globalAgent
assert.throws(() => http.setGlobalProxyFromEnv(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => http.setGlobalProxyFromEnv({ HTTP_PROXY: 'bad' }), { code: 'ERR_PROXY_INVALID_CONFIG' })
assert.throws(() => http.setGlobalProxyFromEnv({ HTTP_PROXY: 'http://test\r\n/' }), { code: 'ERR_PROXY_INVALID_CONFIG' })
assert.throws(() => http.setGlobalProxyFromEnv({ HTTP_PROXY: 'http://localhost/path' }), { code: 'UND_ERR_INVALID_ARG' })
const empty = http.setGlobalProxyFromEnv({})
assert.equal(http.globalAgent, original)
empty()
const env = { http_proxy: 'http://127.0.0.1:8080', NO_PROXY: 'localhost' }
const restore = http.setGlobalProxyFromEnv(env)
try {
  assert.notEqual(http.globalAgent, original)
  assert.equal(http.globalAgent.options.proxyEnv.http_proxy, env.http_proxy)
  assert.equal(https.globalAgent, secure)
  const revoke = http.setGlobalProxyFromEnv({ HTTPS_PROXY: 'https://user:p%40ss@127.0.0.1:8081' })
  try {
    assert.notEqual(https.globalAgent, secure)
  } finally {
    revoke()
  }
} finally {
  restore()
}
assert.equal(http.globalAgent, original)
assert.equal(https.globalAgent, secure)
'ok'
