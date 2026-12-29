const assert = require('node:assert/strict')
const api = require('node:crypto')
const { inspect, types } = require('node:util')

// Web 全局构造器只允许运行库创建实例，模块 API 和全局对象共享同一个实例。
for (const Type of [Crypto, SubtleCrypto, CryptoKey]) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, Type.name)
  assert.equal(descriptor.value, Type)
  assert.ok(!descriptor.enumerable && descriptor.writable && descriptor.configurable)
  assert.equal(Type.length, 0)
  assert.throws(() => new Type(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  assert.equal(Type.prototype[Symbol.toStringTag], Type.name)
}
assert.equal(globalThis.crypto, api.webcrypto)
assert.equal(api.subtle, crypto.subtle)
assert.ok(crypto instanceof Crypto)
assert.ok(api.subtle instanceof SubtleCrypto)
assert.equal(inspect(crypto), 'Crypto {}')
assert.equal(inspect(api.subtle), 'SubtleCrypto {}')
assert.equal(Object.getOwnPropertyDescriptor(globalThis, 'crypto').set, undefined)
assert.deepEqual(Object.keys(Crypto.prototype), ['subtle', 'getRandomValues', 'randomUUID'])
assert.deepEqual(Object.keys(CryptoKey.prototype), ['type', 'extractable', 'algorithm', 'usages'])
assert.equal(api.subtle.deriveBits.length, 2)
assert.equal(api.subtle.unwrapKey.length, 7)
assert.deepEqual(Object.keys(api.subtle), [])

// 绑定错误在 Crypto 同步抛出，在 SubtleCrypto 返回拒绝的 Promise。
const { getRandomValues } = api
const view = new Uint8Array(1)
assert.equal(getRandomValues(view), view)
assert.notEqual(getRandomValues, crypto.getRandomValues)
assert.notEqual(api.randomUUID, crypto.randomUUID)
assert.equal(api.webcrypto.getRandomValues(view), view)
const detached = api.webcrypto.getRandomValues
assert.throws(() => detached(view), { code: 'ERR_INVALID_THIS' })
assert.throws(() => api.webcrypto.getRandomValues.call({}, view), { code: 'ERR_INVALID_THIS' })
assert.equal(api.webcrypto.getRandomValues.call(crypto, view), view)
assert.throws(() => Crypto.prototype.randomUUID.call({}), { code: 'ERR_INVALID_THIS' })
assert.throws(() => crypto.getRandomValues(), { code: 'ERR_MISSING_ARGS' })
await assert.rejects(SubtleCrypto.prototype.digest.call({}), { code: 'ERR_INVALID_THIS' })
await assert.rejects(api.subtle.digest(), { code: 'ERR_MISSING_ARGS' })
for (const key of Object.keys(CryptoKey.prototype)) {
  const getter = Object.getOwnPropertyDescriptor(CryptoKey.prototype, key).get
  assert.throws(() => getter.call({}), { code: 'ERR_INVALID_THIS' })
}

// 检查输出仅包含公开元数据，不展示密钥字节或整张证书。
const key = api.createSecretKey(Buffer.alloc(16))
assert.ok(types.isKeyObject(key))
assert.equal(Object.prototype.toString.call(key), '[object KeyObject]')
const webKey = key.toCryptoKey('AES-GCM', false, ['encrypt'])
assert.ok(webKey instanceof CryptoKey)
assert.ok(types.isCryptoKey(webKey))
assert.equal(inspect(webKey), 'CryptoKey ' + inspect({
  type: 'secret', extractable: false, algorithm: { name: 'AES-GCM', length: 128 }, usages: ['encrypt'],
}))
assert.equal(inspect(webKey, { depth: 0 }), 'CryptoKey [Object]')
const cert = new api.X509Certificate(require('node:tls').rootCertificates[0])
assert.equal(inspect(cert, { depth: 0 }), 'X509Certificate [Object]')
const fields = [
  'subject', 'subjectAltName', 'issuer', 'infoAccess', 'validFrom', 'validTo', 'validFromDate', 'validToDate',
  'fingerprint', 'fingerprint256', 'fingerprint512', 'keyUsage', 'serialNumber', 'signatureAlgorithm', 'signatureAlgorithmOid',
]
assert.equal(inspect(cert), 'X509Certificate ' + inspect(Object.fromEntries(fields.map(name => [name, cert[name]]))))
'ok'
