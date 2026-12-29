const assert = require('node:assert/strict')
const { supports } = SubtleCrypto
const descriptor = Object.getOwnPropertyDescriptor(SubtleCrypto, 'supports')
assert.equal(require('node:crypto').webcrypto.subtle.constructor.supports, supports)
assert.equal(supports.name, 'supports')
assert.equal(supports.length, 2)
assert.ok(descriptor.enumerable && descriptor.configurable && descriptor.writable)
assert.throws(() => new supports('digest', 'SHA-256'), TypeError)

// 只检查能力查询的入参和返回值，不调用被查询的操作。
const empty = new Uint8Array()
const hkdf = { name: 'HKDF', salt: empty, info: empty, hash: 'SHA-256' }
const aes = { name: 'AES-GCM', length: 128 }
const gcm = { name: 'AES-GCM', iv: new Uint8Array(12) }
for (const [operation, algorithm, parameter] of [
  ['digest', 'sha-256'],
  ['generateKey', aes],
  ['importKey', { name: 'ECDSA', namedCurve: 'P-256' }],
  ['exportKey', 'ECDH'],
  ['getPublicKey', 'Ed25519'],
  ['sign', { name: 'ECDSA', hash: { name: 'SHA-384' } }],
  ['verify', 'HMAC'],
  ['encrypt', gcm],
  ['decrypt', 'RSA-OAEP'],
  ['wrapKey', 'AES-KW', 'ECDSA'],
  ['unwrapKey', gcm, { name: 'HMAC', hash: 'SHA-256' }],
  ['deriveBits', hkdf, 128],
  ['deriveKey', hkdf, aes],
  ['encapsulateBits', 'ML-KEM-512'],
  ['decapsulateBits', 'ML-KEM-768'],
  ['encapsulateKey', 'ML-KEM-1024', 'AES-KW'],
  ['decapsulateKey', 'ML-KEM-768', 'HKDF'],
]) {
  assert.equal(supports(operation, algorithm, parameter), true, operation)
  assert.equal(supports(operation, 'unknown', parameter), false, operation)
}
for (const receiver of [undefined, null, {}, crypto.subtle]) {
  assert.equal(supports.call(receiver, 'digest', { name: 'sHa-512' }), true)
}
for (const length of [null, undefined, 0, -0.5, 1.5, 0xffffffff]) {
  assert.equal(supports('wrapKey', 'AES-KW', length), true)
}
const seen = []
for (const operation of ['deriveKey', 'wrapKey', 'unwrapKey']) {
  const source = {
    get name() {
      seen.push(operation)
      return 'unknown'
    },
  }
  assert.equal(supports(operation, source, 'unknown'), false)
}
assert.deepEqual(seen, [])
for (const args of [
  ['Digest', 'SHA-256'],
  ['toString', 'SHA-256'],
  ['digest', { get name() { throw Error('invalid dictionary') } }],
  ['digest', { name: Symbol() }],
  ['generateKey', { ...aes, length: 64 }],
  ['importKey', { name: 'ECDH', namedCurve: 'unknown' }],
  ['exportKey', 'PBKDF2'],
  ['getPublicKey', 'HMAC'],
  ['sign', 'ECDSA'],
  ['verify', { name: 'ECDSA', hash: 'unknown' }],
  ['encrypt', 'AES-GCM'],
  ['decrypt', { ...gcm, additionalData: 'invalid' }],
  ['wrapKey', 'AES-KW', 'HKDF'],
  ['unwrapKey', 'AES-KW', 'HMAC'],
  ['deriveBits', 'ECDH'],
  ['deriveBits', hkdf, '128'],
  ['deriveBits', hkdf, 7],
  ['deriveKey', hkdf],
  ['deriveKey', hkdf, 'AES-GCM'],
  ['encapsulateKey', 'ML-KEM-768', 'RSA-OAEP'],
]) assert.equal(supports(...args), false, args[0])

// 入参转换先于操作分派，未知操作也会报告无效的第三个参数。
for (const args of [[], ['digest']]) {
  assert.throws(() => supports(...args), { name: 'TypeError', code: 'ERR_MISSING_ARGS' })
}
for (const args of [
  [Symbol(), 'SHA-1'],
  ['digest', Symbol()],
  ...[NaN, Infinity, Symbol()].map(value => ['unknown', 'x', value]),
]) {
  assert.throws(() => supports(...args), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' })
}
for (const length of [-1, 2 ** 32]) {
  assert.throws(() => supports('unknown', 'x', length), { name: 'TypeError', code: 'ERR_OUT_OF_RANGE' })
}
'ok'
