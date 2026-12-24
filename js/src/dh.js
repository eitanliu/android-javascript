import { DH, DHGroups } from 'micro-rsa-dsa-dh/dh.js'
import { isProbablePrime } from 'micro-rsa-dsa-dh/primality.js'
import { bytesToNumber, numberToVarBytesBE } from 'micro-rsa-dsa-dh/utils.js'
import { primeSync } from 'bigint-crypto-utils'

function invalid(name, code = 'ERR_INVALID_ARG_TYPE') {
  const ErrorType = code === 'ERR_OUT_OF_RANGE' ? RangeError : TypeError
  throw Object.assign(new ErrorType('Invalid ' + name), { code })
}

function binary(value, encoding) {
  if (typeof value === 'string') return Buffer.from(value, encoding)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (!ArrayBuffer.isView(value)) invalid('key')
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function output(bytes, encoding) {
  if (!bytes) invalid('key state', 'ERR_CRYPTO_INVALID_STATE')
  const buffer = Buffer.from(bytes)
  return encoding && encoding !== 'buffer' ? buffer.toString(encoding) : buffer
}

function groupOf(prime, encoding, generator, generatorEncoding) {
  if (typeof prime === 'number') invalid('custom prime generation', 'ERR_CRYPTO_UNSUPPORTED_OPERATION')
  if (typeof encoding !== 'string' || !Buffer.isEncoding(encoding)) {
    generatorEncoding = generator
    generator = encoding
    encoding = undefined
  }
  const p = bytesToNumber(binary(prime, encoding))
  const g = generator == null || typeof generator === 'number'
    ? BigInt(generator ?? 2) : bytesToNumber(binary(generator, generatorEncoding))
  const name = Object.keys(DHGroups).find(key => DHGroups[key].p === p && DHGroups[key].g === g)
  if (!name) invalid('unsupported group parameters', 'ERR_CRYPTO_UNKNOWN_DH_GROUP')
  return name
}

const states = new WeakMap()
class Exchange {
  constructor(name) {
    if (typeof name !== 'string') invalid('group')
    const group = name.toLowerCase()
    if (!Object.hasOwn(DHGroups, group)) invalid('group', 'ERR_CRYPTO_UNKNOWN_DH_GROUP')
    const { p, g } = DHGroups[group]
    states.set(this, { dh: DH(group), prime: numberToVarBytesBE(p), generator: numberToVarBytesBE(g) })
    Object.defineProperty(this, 'verifyError', { value: 0, enumerable: true })
  }
  getPrime(encoding) {
    return output(states.get(this).prime, encoding)
  }
  getGenerator(encoding) {
    return output(states.get(this).generator, encoding)
  }
  getPublicKey(encoding) {
    return output(states.get(this).publicKey, encoding)
  }
  getPrivateKey(encoding) {
    return output(states.get(this).privateKey, encoding)
  }
  generateKeys(encoding) {
    const state = states.get(this)
    state.privateKey ??= state.dh.randomPrivateKey()
    state.publicKey = state.dh.getPublicKey(state.privateKey)
    return this.getPublicKey(encoding)
  }
  computeSecret(peer, inputEncoding, outputEncoding) {
    const state = states.get(this)
    if (!state.privateKey) invalid('private key', 'ERR_CRYPTO_INVALID_STATE')
    const bytes = binary(peer, inputEncoding)
    if (bytes.length > state.prime.length) invalid('peer key', 'ERR_CRYPTO_INVALID_KEYLEN')
    const fixed = Buffer.alloc(state.prime.length)
    fixed.set(bytes, fixed.length - bytes.length)
    return output(state.dh.getSharedSecret(state.privateKey, fixed), outputEncoding)
  }
}

class DiffieHellmanGroup extends Exchange {}
class DiffieHellman extends Exchange {
  constructor(...args) {
    super(groupOf(...args))
  }
  setPrivateKey(key, encoding) {
    const state = states.get(this)
    const data = binary(key, encoding)
    if (!data.length || data.length > state.prime.length) invalid('private key', 'ERR_CRYPTO_INVALID_KEYLEN')
    const fixed = Buffer.alloc(state.prime.length)
    fixed.set(data, fixed.length - data.length)
    state.dh.getPublicKey(fixed)
    state.privateKey = fixed
    return this
  }
  setPublicKey(key, encoding) {
    states.get(this).publicKey = Buffer.from(binary(key, encoding))
    return this
  }
}

function group(name) {
  return new DiffieHellmanGroup(name)
}

function validateOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options')
}

function generatePrimeSync(size, options = {}) {
  if (typeof size !== 'number') invalid('size')
  if (!Number.isInteger(size) || size < 2 || size > 0x7fffffff) invalid('size', 'ERR_OUT_OF_RANGE')
  validateOptions(options)
  for (const name of ['safe', 'bigint']) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') invalid(name)
  }
  if (options.safe || options.add != null || options.rem != null) {
    invalid('unsupported prime constraints', 'ERR_CRYPTO_UNSUPPORTED_OPERATION')
  }
  const value = primeSync(size, 64)
  return options.bigint ? value : Uint8Array.from(numberToVarBytesBE(value)).buffer
}

function asynchronous(method) {
  return (input, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') invalid('callback')
    Promise.resolve().then(() => method(input, options)).then(value => callback(undefined, value), callback)
  }
}

export function dhMethods(randomBytes) {
  function checkPrimeSync(candidate, options = {}) {
    validateOptions(options)
    const { checks = 0 } = options
    if (typeof checks !== 'number' || typeof candidate === 'string') invalid('candidate or checks')
    if (!Number.isInteger(checks) || checks < 0 || checks > 0x7fffffff) invalid('checks', 'ERR_OUT_OF_RANGE')
    const value = typeof candidate === 'bigint' ? candidate : bytesToNumber(binary(candidate))
    if (value < 0n) invalid('candidate', 'ERR_OUT_OF_RANGE')
    return isProbablePrime(value, Math.max(64, checks), randomBytes)
  }
  return {
    DiffieHellman, DiffieHellmanGroup, getDiffieHellman: group, createDiffieHellmanGroup: group,
    createDiffieHellman: (...args) => new DiffieHellman(...args),
    checkPrimeSync, checkPrime: asynchronous(checkPrimeSync),
    generatePrimeSync, generatePrime: asynchronous(generatePrimeSync),
  }
}
