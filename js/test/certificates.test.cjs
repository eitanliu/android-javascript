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
