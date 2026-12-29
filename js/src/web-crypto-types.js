import { constructorNames } from './properties'
import { alternateCall } from './host-sync'
import { supportsOperation } from './web-crypto-support'

function invalidReceiver(type) {
  return Object.assign(new TypeError('Value of "this" must be of type ' + type), { code: 'ERR_INVALID_THIS' })
}

function illegalConstructor() {
  throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
}

// 各会话只公开自己的 Crypto 和 SubtleCrypto 实例。模块级函数仍可解构调用。
export function installWebCrypto({ CryptoKey, methods, randomUUID, fillWeb }) {
  const permission = Symbol()
  class SubtleCrypto {
    constructor(token = undefined) {
      if (token !== permission) illegalConstructor()
    }
    static supports(operation, algorithm, lengthOrAlgorithm = null) {
      return supportsOperation(arguments, methods, CryptoKey)
    }
  }
  Object.defineProperty(SubtleCrypto, 'supports', { enumerable: true })
  const subtle = new SubtleCrypto(permission)
  for (const name of [
    'encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits',
    'importKey', 'exportKey', 'wrapKey', 'unwrapKey', 'getPublicKey', 'encapsulateBits',
    'encapsulateKey', 'decapsulateBits', 'decapsulateKey',
  ]) {
    const operation = methods[name]
    const required = name === 'deriveBits' ? 2 : operation.length
    const method = {
      [name](...args) {
        if (this !== subtle) return Promise.reject(invalidReceiver('SubtleCrypto'))
        if (args.length < required) {
          const message = "Failed to execute '" + name + "' on 'SubtleCrypto': " + required +
            ' arguments required, but only ' + args.length + ' present.'
          return Promise.reject(Object.assign(new TypeError(message), { code: 'ERR_MISSING_ARGS' }))
        }
        return operation(...args)
      },
    }[name]
    Object.defineProperty(method, 'length', { value: required })
    SubtleCrypto.prototype[name] = method
  }

  class Crypto {
    constructor(token = undefined) {
      if (token !== permission) illegalConstructor()
    }
    get subtle() {
      if (this !== webcrypto) throw invalidReceiver('Crypto')
      return subtle
    }
    getRandomValues(target) {
      return randomValues(this, arguments.length, target, false)
    }
    randomUUID() {
      if (this !== webcrypto) throw invalidReceiver('Crypto')
      return randomUUID()
    }
  }
  const webcrypto = new Crypto(permission)
  function randomValues(receiver, count, target, wait) {
    if (receiver !== webcrypto) throw invalidReceiver('Crypto')
    if (!count) {
      throw Object.assign(new TypeError("Failed to execute 'getRandomValues' on 'Crypto': 1 argument required, but only 0 present."), {
        code: 'ERR_MISSING_ARGS',
      })
    }
    return fillWeb(target, wait)
  }
  alternateCall(webcrypto.getRandomValues, function (target) {
    return randomValues(this, arguments.length, target, true)
  })
  for (const key of ['subtle', 'getRandomValues', 'randomUUID']) {
    Object.defineProperty(Crypto.prototype, key, { enumerable: true })
  }
  const types = { Crypto, SubtleCrypto, CryptoKey }
  constructorNames(types, true)
  for (const [name, value] of Object.entries(types)) {
    if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  return webcrypto
}
