const assert = require('node:assert/strict')
const c = require('node:crypto')
// 原生 Node.js 对固定公开测试输入分两段加密，分别核对每一段及认证标签。
for (const [size, hex, tag] of [
  [16, 'f814410f37b075e94ac9996462c8afa18b4c7e0cf36641355dbb73eba38d507e042b3e', '6664886ef84db9f61275792c435a2e46'],
  [24, '70a46311ce88f0ae3e6a56ba432d41e02602f9270180dc721da127cf67e2670c45955e', '30d63f524555bd14a140e0473355ccc4'],
  [32, '3f651068d8c17e0df6c0b3c9d9aebdff97b8729574680f0159366ab8f2fd0d5bd52702', '3484c8a00b4f02b45787fc683a7f7978'],
]) {
  const name = 'aes-' + size * 8 + '-gcm'
  const key = Buffer.alloc(size, size)
  const iv = Buffer.alloc(12, size + 1)
  const cipher = c.createCipheriv(name, key, iv)
  assert.equal(cipher.setAutoPadding(false), cipher)
  assert.throws(() => cipher.getAuthTag(), { code: 'ERR_CRYPTO_INVALID_STATE' })
  cipher.setAAD(Buffer.from('header')).setAAD(Buffer.of(42))
  assert.equal(cipher.update('前缀').toString('hex'), hex.slice(0, 12))
  assert.equal(cipher.update(Buffer.alloc(29, 37)).toString('hex'), hex.slice(12))
  assert.equal(cipher.final().length, 0)
  assert.equal(cipher.getAuthTag().toString('hex'), tag)
  assert.throws(() => cipher.setAutoPadding(), { code: 'ERR_CRYPTO_INVALID_STATE' })
  const encrypted = Buffer.from(hex, 'hex')
  const expected = Buffer.concat([Buffer.from('前缀'), Buffer.alloc(29, 37)])
  const decipher = c.createDecipheriv(name, key, iv)
  decipher.setAAD(Buffer.from('header*')).setAuthTag(Buffer.from(tag, 'hex'))
  assert.deepStrictEqual(Buffer.concat([decipher.update(encrypted), decipher.final()]), expected)
  const rejected = c.createDecipheriv(name, key, iv)
  rejected.setAAD(Buffer.from('header*')).setAuthTag(Buffer.alloc(16))
  rejected.update(encrypted)
  assert.throws(() => rejected.final())
}
const key = c.randomBytes(16)
const iv = c.randomBytes(12)
const encoder = c.createCipheriv('aes-128-gcm', key, iv)
const data = encoder.update('a', 'utf8', 'base64') + encoder.update('bcde', 'utf8', 'base64') + encoder.final('base64')
const decoder = c.createDecipheriv('aes-128-gcm', key, iv)
decoder.setAuthTag(encoder.getAuthTag())
assert.equal(Buffer.concat([decoder.update(data, 'base64'), decoder.final()]).toString(), 'abcde')
'ok'
