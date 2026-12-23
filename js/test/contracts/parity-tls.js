const assert = require('node:assert/strict')
const tls = require('node:tls')
const { X509Certificate } = require('node:crypto')
assert.equal(tls.CLIENT_RENEG_LIMIT, 3)
assert.equal(tls.CLIENT_RENEG_WINDOW, 600)
assert.equal(tls.DEFAULT_ECDH_CURVE, 'auto')
assert.equal(require('constants').defaultCoreCipherList, tls.DEFAULT_CIPHERS)
assert.ok(Array.isArray(tls.getCertificateCompressionAlgorithms()))
assert.notEqual(tls.getCertificateCompressionAlgorithms(), tls.getCertificateCompressionAlgorithms())
const context = tls.createSecureContext({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })
assert.ok(context instanceof tls.SecureContext)
assert.equal(context.context.getMinProto(), 771)
assert.equal(context.context.getMaxProto(), 771)
assert.throws(() => tls.createSecureContext({ minVersion: 'invalid' }), { code: 'ERR_TLS_INVALID_PROTOCOL_VERSION' })
assert.throws(() => tls.createSecureContext({ ciphers: 'invalid' }), { code: 'ERR_SSL_NO_CIPHER_MATCH' })
assert.ok(tls.rootCertificates.length > 0)
assert.equal(Object.isFrozen(tls.rootCertificates), true)
assert.equal(tls.rootCertificates, tls.getCACertificates('bundled'))
assert.ok(Array.isArray(tls.getCACertificates('system')))
assert.ok(Array.isArray(tls.getCACertificates('extra')))
assert.throws(() => tls.getCACertificates('unknown'), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => tls.setDefaultCACertificates(['bad']), { code: 'ERR_CRYPTO_OPERATION_FAILED' })
const previous = tls.getCACertificates()
try {
  tls.setDefaultCACertificates([tls.rootCertificates[0]])
  const selected = tls.getCACertificates('default')
  assert.equal(selected.length, 1)
  assert.equal(new X509Certificate(selected[0]).fingerprint256, new X509Certificate(tls.rootCertificates[0]).fingerprint256)
} finally {
  tls.setDefaultCACertificates(previous)
}
const certificate = { subjectaltname: 'DNS:example.test, DNS:*.a.test, IP Address:127.0.0.1' }
for (const host of ['example.test', 'www.a.test', '127.0.0.1']) {
  assert.equal(tls.checkServerIdentity(host, certificate), undefined)
}
for (const host of ['invalid.test', 'a.test', 'a.b.a.test', '127.0.0.2']) {
  assert.equal(tls.checkServerIdentity(host, certificate).code, 'ERR_TLS_CERT_ALTNAME_INVALID')
}
'ok'
