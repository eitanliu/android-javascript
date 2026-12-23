const assert = require('node:assert/strict')
const { X509Certificate, createPublicKey } = require('node:crypto')
const roots = require('node:tls').rootCertificates
const first = new X509Certificate(roots[0])
let accessCount = 0
assert.equal(first.issuerCertificate, undefined)
assert.throws(() => first.verify(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => first.checkPrivateKey(first.publicKey), { code: 'ERR_INVALID_ARG_VALUE' })
assert.equal(first.checkIssued(new X509Certificate(roots[1])), false)
assert.equal(first.verify(new X509Certificate(roots[1]).publicKey), false)
for (const pem of roots) {
  const cert = new X509Certificate(pem)
  if (cert.infoAccess) {
    assert.match(cert.infoAccess, /(?:OCSP|CA Issuers) - URI:/)
    accessCount++
  }
  if (cert.keyUsage) assert.ok(cert.keyUsage.every(id => /^\d+\./.test(id)))
  assert.ok(cert.signatureAlgorithm)
  assert.match(cert.signatureAlgorithmOid, /^\d+(\.\d+)+$/)
  assert.equal(cert.publicKey.type, 'public')
  assert.equal(cert.checkIssued(cert), true)
  assert.equal(cert.verify(cert.publicKey), true)
  const exported = cert.publicKey.export({ format: 'pem', type: 'spki' })
  assert.ok(createPublicKey(exported).equals(cert.publicKey))
}
assert.ok(accessCount > 0)
'ok'
