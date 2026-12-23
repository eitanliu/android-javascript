const assert = require('node:assert/strict')
const tls = require('node:tls')
const certificate = { subjectaltname: 'DNS:example.test, DNS:*.a.test, IP Address:127.0.0.1' }
for (const host of ['example.test', 'www.a.test', '127.0.0.1']) {
  assert.equal(tls.checkServerIdentity(host, certificate), undefined)
}
for (const host of ['invalid.test', 'a.test', 'a.b.a.test', '127.0.0.2']) {
  assert.equal(tls.checkServerIdentity(host, certificate).code, 'ERR_TLS_CERT_ALTNAME_INVALID')
}
'ok'
