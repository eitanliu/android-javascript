const assert = require('node:assert/strict')
const crypto = require('node:crypto')
for (const algorithm of ['ec', 'ed25519', 'x25519', 'ml-kem-512', 'ml-kem-768', 'ml-kem-1024']) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync(algorithm, { namedCurve: 'prime256v1' })
  for (const format of ['der', 'pem']) {
    const spki = publicKey.export({ type: 'spki', format })
    assert.ok(publicKey.equals(crypto.createPublicKey({ key: spki, type: 'spki', format })))
    for (const type of algorithm === 'ec' ? ['pkcs8', 'sec1'] : ['pkcs8']) {
      const key = privateKey.export({ type, format })
      const restored = crypto.createPrivateKey({ key, format, type })
      assert.ok(restored.equals(privateKey))
      assert.ok(crypto.createPublicKey(restored).equals(publicKey))
    }
  }
}
'ok'
