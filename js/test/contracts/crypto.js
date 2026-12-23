const assert = require('assert').strict
const native = require('crypto')
assert.equal(native.createHash('sha256').update('he').update('llo').digest('hex'),
  '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
assert.equal(native.createHmac('sha256', 'test').update('hello').digest('hex'),
  'f151ea24bda91a18e89b8bb5793ef324b2a02133cce15a28a719acbd2e58a986')
assert.equal(native.pbkdf2Sync('p', 's', 10, 16, 'sha256').toString('hex'), '1d6f1f7051b420b93e23f010e486cfea')
assert.equal(native.randomBytes(0).length, 0)
const first = native.randomBytes(32)
const second = await require('util').promisify(native.randomBytes)(32)
assert.ok(!native.timingSafeEqual(first, second))
assert.ok(native.timingSafeEqual(first, Buffer.from(first)))
assert.ok(/^[a-f0-9-]{36}$/.test(native.randomUUID()))
const view = new Uint32Array(8)
assert.equal(native.getRandomValues(view), view)
assert.ok(view.some(x => x !== 0))
assert.equal(Buffer.from(await crypto.subtle.digest('SHA-256', first)).toString('hex'),
  native.createHash('sha256').update(first).digest('hex'))
const iv = native.randomBytes(12)
const cipher = native.createCipheriv('aes-256-gcm', first, iv)
const body = Buffer.concat([cipher.update('你好'), cipher.final()])
const decipher = native.createDecipheriv('aes-256-gcm', first, iv)
decipher.setAuthTag(cipher.getAuthTag())
assert.equal(Buffer.concat([decipher.update(body), decipher.final()]).toString(), '你好')
const keys = native.generateKeyPairSync('ed25519')
const signature = native.sign(null, body, keys.privateKey)
assert.equal(native.verify(null, body, keys.publicKey, signature), true)
'ok'
