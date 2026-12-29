const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { once } = require('node:events')
const { Transform } = require('node:stream')
const { Cipheriv, Decipheriv, DiffieHellman, DiffieHellmanGroup, ECDH } = crypto
const namespace = await import('node:crypto')

// 原生方法的参数个数包括必填位置和默认参数之前的可选位置。
for (const [key, arity] of Object.entries({
  checkPrime: 1, checkPrimeSync: 1, createCipheriv: 4, createDecipheriv: 4, createDiffieHellman: 4,
  generatePrimeSync: 1, getCipherInfo: 2, generateKeyPairSync: 2, randomFill: 4, randomFillSync: 1,
  randomUUIDv7: 1, scrypt: 4, scryptSync: 3, timingSafeEqual: 0, hash: 3,
  Cipheriv: 4, Decipheriv: 4, DiffieHellman: 4, DiffieHellmanGroup: 1, ECDH: 1,
})) {
  assert.equal(crypto[key], namespace[key])
  assert.equal(crypto[key].length, arity, key)
  if (key !== 'timingSafeEqual') assert.equal(crypto[key].name, key)
}

function ownMethod(target, key, arity) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  assert.ok(descriptor, key)
  assert.equal(descriptor.value.length, arity, key)
  assert.equal(descriptor.enumerable, true, key)
  assert.equal(descriptor.configurable, true, key)
  assert.equal(descriptor.writable, true, key)
}

// 构造器共用延迟初始化的流基类，调用工厂、直接调用或继承构造器均保留同一组实例方法。
const lazy = Object.getPrototypeOf(crypto.Hash.prototype)
for (const Type of [Cipheriv, Decipheriv]) {
  assert.equal(Object.getPrototypeOf(Type), lazy.constructor)
  assert.equal(Object.getPrototypeOf(Type.prototype), lazy)
  assert.equal(Object.getPrototypeOf(lazy.constructor), Transform)
  assert.equal(Type.prototype.constructor, Type)
  for (const [key, arity] of Object.entries({ update: 3, final: 1, setAutoPadding: 1, setAAD: 2 })) {
    ownMethod(Type.prototype, key, arity)
    assert.equal(Cipheriv.prototype[key], Decipheriv.prototype[key])
  }
}
ownMethod(Cipheriv.prototype, 'getAuthTag', 0)
ownMethod(Decipheriv.prototype, 'setAuthTag', 2)
assert.equal(typeof Cipheriv.prototype.setAuthTag, 'undefined')
assert.equal(typeof Decipheriv.prototype.getAuthTag, 'undefined')
const algorithm = 'aes-256-gcm'
const secret = crypto.randomBytes(32)
const iv = crypto.randomBytes(12)
const message = Buffer.from('stream contract')
const encoder = Cipheriv(algorithm, secret, iv, { highWaterMark: 15 })
assert.ok(encoder instanceof Cipheriv && encoder instanceof Transform)
assert.equal(Object.hasOwn(encoder, '_readableState'), false)
assert.equal(Object.hasOwn(encoder, '_writableState'), false)
assert.equal(encoder.setAutoPadding(false), encoder)
assert.equal(encoder.setAAD('616164', { encoding: 'hex', plaintextLength: message.length }), encoder)
assert.equal(encoder.readableHighWaterMark, 15)
assert.equal(encoder.writableHighWaterMark, 15)
const chunks = []
encoder.on('data', data => chunks.push(data))
const ended = once(encoder, 'end')
encoder.end(message)
await ended
class Decoder extends Decipheriv {}
const decoder = new Decoder(algorithm, secret, iv)
assert.ok(decoder instanceof Decoder && decoder instanceof Decipheriv)
assert.equal(decoder.setAuthTag(encoder.getAuthTag().toString('hex'), 'hex'), decoder)
decoder.setAAD(Buffer.from('aad'))
assert.deepEqual(Buffer.concat([decoder.update(Buffer.concat(chunks)), decoder.final()]), message)
const info = crypto.getCipherInfo(algorithm)
assert.deepEqual(crypto.getCipherInfo(info.nid), info)
assert.deepEqual(crypto.getCipherInfo(info.name), info)
assert.equal(crypto.getCipherInfo(algorithm, { keyLength: 31 }), undefined)
assert.throws(() => crypto.getCipherInfo(algorithm, { ivLength: 1.5 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => crypto.getCipherInfo(null), { code: 'ERR_INVALID_ARG_TYPE' })

// 命名组与显式参数的实例分别拥有可枚举的方法，命名组不提供密钥设置入口。
for (const Type of [DiffieHellman, DiffieHellmanGroup, ECDH]) {
  assert.equal(Object.getPrototypeOf(Type), Function.prototype)
  assert.equal(Object.getPrototypeOf(Type.prototype), Object.prototype)
  assert.equal(Type.prototype.constructor, Type)
  ownMethod(Type.prototype, 'computeSecret', 3)
  ownMethod(Type.prototype, 'getPrivateKey', 1)
  ownMethod(Type.prototype, 'getPublicKey', Type === ECDH ? 2 : 1)
  ownMethod(Type.prototype, 'generateKeys', Type === ECDH ? 2 : 1)
  if (Type !== DiffieHellmanGroup) {
    ownMethod(Type.prototype, 'setPrivateKey', 2)
    ownMethod(Type.prototype, 'setPublicKey', 2)
  }
}
for (const key of ['generateKeys', 'computeSecret', 'getPrime', 'getGenerator', 'getPublicKey', 'getPrivateKey']) {
  assert.equal(DiffieHellmanGroup.prototype[key], DiffieHellman.prototype[key])
}
ownMethod(DiffieHellman.prototype, 'getPrime', 1)
ownMethod(DiffieHellman.prototype, 'getGenerator', 1)
ownMethod(ECDH, 'convertKey', 5)
const group = DiffieHellmanGroup('modp14')
assert.ok(group instanceof DiffieHellmanGroup)
assert.equal(group.setPublicKey, undefined)
const explicit = DiffieHellman(group.getPrime(), group.getGenerator())
assert.ok(explicit instanceof DiffieHellman)
assert.deepEqual(explicit.getPrime(), group.getPrime())
const ec = ECDH('prime256v1')
assert.ok(ec instanceof ECDH)
const publicKey = ec.generateKeys()
assert.deepEqual(ec.getPublicKey(), publicKey)
assert.deepEqual(ECDH.convertKey(publicKey, 'prime256v1', undefined, undefined, 'compressed'),
  ec.getPublicKey(undefined, 'compressed'))

// 字节比较拒绝字符串与不同长度，随机填充的零长度回调在返回前完成。
assert.equal(crypto.timingSafeEqual(Uint8Array.of(4), new DataView(Uint8Array.of(4).buffer)), true)
assert.throws(() => crypto.timingSafeEqual('x', 'x'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => crypto.timingSafeEqual(Buffer.of(1), Buffer.alloc(0)), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' })
assert.throws(() => crypto.randomUUIDv7({ disableEntropyCache: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
const empty = Buffer.alloc(0)
let called = false
crypto.randomFill(empty, (error, value) => {
  assert.equal(error, null)
  assert.equal(value, empty)
  called = true
})
assert.equal(called, true)
const target = new Uint16Array(10)
await new Promise((resolve, reject) => {
  crypto.randomFill(target, 1, 8, (error, result) => error ? reject(error) : resolve(result))
})
assert.equal(target[0], 0)
assert.equal(target[9], 0)
const digest = crypto.hash('sha256', message, { outputEncoding: 'buffer' })
assert.deepEqual(crypto.hash('sha256', message, 'BUFFER'), digest)
assert.equal(crypto.hash('sha256', message), digest.toString('hex'))
assert.throws(() => crypto.hash('sha256', message, { outputEncoding: 'bad' }), { code: 'ERR_INVALID_ARG_VALUE' })
'ok'
