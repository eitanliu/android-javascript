const test = require('node:test')
const assert = require('node:assert/strict')
const { X509Certificate } = require('node:crypto')
const { rootCertificates } = require('node:tls')
const sandbox = require('./sandbox.cjs')

// 只用本机 Node 自带的公开根证书比对 PEM、DER、有效期和指纹，不导入任何私钥。
test('certificateFormats', async () => {
  const run = await sandbox()
  for (const pem of rootCertificates.slice(0, 3)) {
    const expected = new X509Certificate(pem)
    const output = await run(`
      const { X509Certificate } = require('crypto')
      const x = new X509Certificate(${JSON.stringify(pem)})
      const other = new X509Certificate(x.raw)
      ;[x.serialNumber, x.validFrom, x.validTo, x.fingerprint256, other.fingerprint512, x.ca, other.toString()]
    `, true)
    assert.deepEqual(JSON.parse(output), [
      expected.serialNumber, expected.validFrom, expected.validTo, expected.fingerprint256,
      expected.fingerprint512, expected.ca, expected.toString(),
    ])
  }
})

// 两个运行环境仅交换公开 JWK 和签名，双向检查原生互操作。
test('ecSignatureInterop', async () => {
  const crypto = require('node:crypto')
  const source = Buffer.from('Node.js Android')
  const run = await sandbox()
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const key = pair.publicKey.export({ format: 'jwk' })
  const signatures = Array.from({ length: 16 }, () => crypto.sign('sha256', source, pair.privateKey).toString('hex'))
  const result = JSON.parse(await run(`
    const c = require('crypto')
    const data = Buffer.from('Node.js Android')
    const input = c.createPublicKey({ key: ${JSON.stringify(key)}, format: 'jwk' })
    const pair = c.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const signatures = ${JSON.stringify(signatures)}
    const valid = signatures.every(hex => {
      const signature = Buffer.from(hex, 'hex')
      return c.verify('sha256', data, input, signature)
        && !c.verify('sha256', Buffer.from('other'), input, signature)
        && !c.verify('sha256', data, pair.publicKey, signature)
        && !c.verify('sha256', data, input, signature.subarray(0, 8))
    })
    const output = c.sign('sha256', data, pair.privateKey)
    ;[valid, pair.publicKey.export({ format: 'jwk' }), output.toString('hex')]
  `, true))
  assert.equal(result[0], true)
  const fromSandbox = crypto.createPublicKey({ key: result[1], format: 'jwk' })
  assert.equal(crypto.verify('sha256', source, fromSandbox, Buffer.from(result[2], 'hex')), true)
})
