import { keyInterop } from './review-crypto.mjs'

// 宿主平台与并行度只在各自环境中核对归属，不把平台值跨端判为相同。
function identity(require) {
  const assert = require('node:assert/strict')
  const os = require('node:os')
  const prototype = globalThis.Navigator.prototype
  const current = globalThis.navigator
  for (const key of ['hardwareConcurrency', 'platform', 'language', 'languages', 'userAgent', 'locks']) {
    const property = Object.getOwnPropertyDescriptor(prototype, key)
    assert.equal(property.set, undefined)
    assert.ok(property.enumerable && property.configurable)
    assert.equal(property.get.call(current), current[key])
    assert.throws(() => property.get.call({}), TypeError)
    assert.equal(Reflect.set(current, key, undefined), false)
  }
  assert.equal(current.hardwareConcurrency, os.availableParallelism())
  assert.ok(current.hardwareConcurrency > 0)
  assert.equal(current.locks, require('node:worker_threads').locks)
  assert.ok(Object.isFrozen(current.languages))
  assert.deepEqual(current.languages, [current.language])
  assert.ok(current.language.length > 0)
  assert.ok(current.platform.length > 0)
  assert.equal(current.userAgent, process.versions.node ? 'Node.js/' + process.versions.node.split('.')[0] : process.release.name)
  return 'ok'
}

// 只使用本次创建的不可导出测试对象，检查公开元数据和检查器输出。不会返回键内容。
async function metadata(require) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const instance = globalThis.crypto
  assert.equal(globalThis.SubtleCrypto.supports('digest', 'SHA-256'), true)
  assert.equal(globalThis.SubtleCrypto.supports('digest', 'unknown-algorithm'), false)
  const key = await instance.subtle.importKey(
    'raw', Uint8Array.of(1, 2, 3), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  for (const [value, Type] of [[instance, Crypto], [instance.subtle, SubtleCrypto], [key, CryptoKey]]) {
    assert.ok(value instanceof Type)
    assert.equal(Type.prototype[Symbol.toStringTag], Type.name)
    assert.equal(Object.prototype.toString.call(value), '[object ' + Type.name + ']')
  }
  const fields = { type: 'secret', extractable: false, algorithm: { name: 'HMAC', length: 24, hash: { name: 'SHA-256' } }, usages: ['sign'] }
  for (const [name, expected] of Object.entries(fields)) {
    const property = Object.getOwnPropertyDescriptor(CryptoKey.prototype, name)
    const value = property.get.call(key)
    assert.equal(value, key[name])
    assert.deepEqual(value, expected)
    assert.equal(property.set, undefined)
    assert.throws(() => property.get.call({}), { code: 'ERR_INVALID_THIS' })
  }
  const format = CryptoKey.prototype[inspect.custom]
  assert.equal(format.call(key, 2, { depth: 2 }), 'CryptoKey ' + inspect(fields, { depth: 1 }))
  assert.equal(format.call(key, -1, {}), key)
  return 'ok'
}

// 只通过全局对象调用 Web Crypto，复用公开的往返检查。两端均不回传随机值、密钥或密文。
async function webOperations(require, interop) {
  const assert = require('node:assert/strict')
  const subtle = globalThis.crypto.subtle
  assert.equal(Object.getOwnPropertyDescriptor(Crypto.prototype, 'subtle').get.call(globalThis.crypto), subtle)
  const sample = new Uint8Array(8)
  assert.equal(globalThis.crypto.getRandomValues(sample), sample)
  assert.match(globalThis.crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  await interop(require, { globalEntry: true })
  const input = await subtle.importKey('raw', Uint8Array.of(1, 2, 3), 'HKDF', false, ['deriveBits', 'deriveKey'])
  const algorithm = { name: 'HKDF', hash: 'SHA-256', salt: sample, info: Uint8Array.of(4) }
  const aes = { name: 'AES-GCM', length: 128 }
  const key = await subtle.deriveKey(algorithm, input, aes, true, ['encrypt'])
  const expected = await subtle.deriveBits(algorithm, input, aes.length)
  assert.deepEqual(new Uint8Array(await subtle.exportKey('raw', key)), new Uint8Array(expected))
  const name = 'ML-KEM-512'
  const pair = await subtle.generateKey(name, false, ['encapsulateBits', 'decapsulateBits', 'encapsulateKey', 'decapsulateKey'])
  const bits = await subtle.encapsulateBits(name, pair.publicKey)
  const opened = await subtle.decapsulateBits(name, pair.privateKey, bits.ciphertext)
  assert.deepEqual(new Uint8Array(opened), new Uint8Array(bits.sharedKey))
  const sealed = await subtle.encapsulateKey(name, pair.publicKey, aes, true, ['encrypt'])
  const restored = await subtle.decapsulateKey(name, pair.privateKey, sealed.ciphertext, aes, true, ['encrypt'])
  assert.deepEqual(Buffer.from(await subtle.exportKey('raw', restored)), Buffer.from(await subtle.exportKey('raw', sealed.sharedKey)))
  return 'ok'
}

export function globalEnvironmentCases() {
  function sample(name, run, types) {
    const id = 'behavior/global-environment-' + name
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['global'], apis: Object.keys(types),
      globalVerificationTypes: types,
      source: 'return await (' + run + ')(require' + (run === webOperations ? ', ' + keyInterop : '') + ')',
    }
  }
  const getters = (type, names) =>
    Object.fromEntries(names.map(name => ['global.' + type + '.prototype.' + name, 'getter']))
  return [
    sample('navigator', identity, getters('Navigator', [
      'hardwareConcurrency', 'platform', 'language', 'languages', 'userAgent', 'locks',
    ])),
    sample('key-metadata', metadata, {
      ...getters('CryptoKey', ['type', 'extractable', 'algorithm', 'usages']),
      'global.CryptoKey.prototype[Symbol.for("nodejs.util.inspect.custom")]': 'call',
      'global.CryptoKey.prototype[Symbol.toStringTag]': 'value',
      'global.Crypto.prototype[Symbol.toStringTag]': 'value',
      'global.SubtleCrypto.prototype[Symbol.toStringTag]': 'value',
      'global.SubtleCrypto.supports': 'call',
    }),
    sample('web-operations', webOperations, {
      'global.Crypto.prototype.subtle': 'getter',
      'global.Crypto.prototype.getRandomValues': 'call',
      'global.Crypto.prototype.randomUUID': 'call',
      ...Object.fromEntries([
        'digest', 'generateKey', 'importKey', 'exportKey', 'getPublicKey', 'sign', 'verify', 'encrypt', 'decrypt',
        'wrapKey', 'unwrapKey', 'deriveKey', 'deriveBits', 'encapsulateBits', 'decapsulateBits', 'encapsulateKey', 'decapsulateKey',
      ].map(key => ['global.SubtleCrypto.prototype.' + key, 'call'])),
    }),
  ]
}
