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

export function globalEnvironmentCases() {
  function sample(name, run, types) {
    const id = 'behavior/global-environment-' + name
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['global'], apis: Object.keys(types),
      globalVerificationTypes: types, source: 'return await (' + run + ')(require)',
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
  ]
}
