const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const sandbox = require('./sandbox.cjs')
const fixture = require('./audit/rsa-fixture.cjs')
const exchange = require('./audit/rsa.cjs')

// 原生生成的证书、密文和签名请求交给隔离环境，输出再由原生公私钥核对。
test('rsaAndCertificates', async t => {
  const { input, publicKey, privateKey } = fixture.bundle()
  const data = { ...fixture.request(), ...input }
  exchange(require, data)
  const run = await sandbox({ 'input.json': JSON.stringify(data) })
  t.after(run.close)
  const script = '(' + exchange + ")(require, require('./input.json'))"
  const { output, signed, kem, extra } = JSON.parse(await run(script))
  for (const [oaepHash, value] of Object.entries(extra)) {
    assert.equal(crypto.privateDecrypt({ key: privateKey, oaepHash }, Buffer.from(value, 'base64')).toString(), 'sample')
  }
  const shared = crypto.decapsulate(privateKey, Buffer.from(kem.ciphertext, 'base64'))
  assert.equal(crypto.createHash('sha256').update(shared).digest('hex'), kem.expected)
  const options = { key: privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from('checked') }
  assert.equal(crypto.privateDecrypt(options, Buffer.from(output, 'base64')).toString(), 'sample')
  assert.equal(crypto.publicDecrypt(publicKey, Buffer.from(signed, 'base64')).toString(), 'sample')
})
