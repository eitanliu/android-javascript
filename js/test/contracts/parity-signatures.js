const assert = require('node:assert/strict')
const crypto = require('node:crypto')
for (const [namedCurve, algorithm] of [['prime256v1', 'sha256'], ['secp384r1', 'sha384'], ['secp521r1', 'sha512']]) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve })
  const message = Buffer.from('hello')
  const exported = publicKey.export({ format: 'jwk' })
  const imported = crypto.createPublicKey({ key: exported, format: 'jwk' })
  const signer = crypto.createSign(algorithm)
  signer.update('he')
  signer.update('llo')
  const signature = signer.sign(privateKey)
  assert.equal(crypto.verify(algorithm, message, imported, signature), true)
  const signed = crypto.sign(algorithm, message, { key: privateKey, dsaEncoding: 'ieee-p1363' })
  const verifier = crypto.createVerify(algorithm)
  verifier.update('hello')
  assert.equal(verifier.verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, signed), true)
  assert.equal(crypto.verify(algorithm, Buffer.from('other'), imported, signature), false)
}
'ok'
