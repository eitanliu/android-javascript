import { DH, DHGroups } from 'micro-rsa-dsa-dh/dh.js'
import { isProbablePrime, isProbablySafePrime } from 'micro-rsa-dsa-dh/primality.js'
import { bytesToNumber, numberToVarBytesBE } from 'micro-rsa-dsa-dh/utils.js'
import { gcd, primeSync, randBetween } from 'bigint-crypto-utils'
import { alternateCall } from './host-sync'
import { constructorNames } from './properties'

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

function integerKey(bytes, encoding) {
  let index = 0
  while (bytes?.[index] === 0) index++
  return output(bytes?.subarray(index), encoding)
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
  return name ?? { p, g, q: (p - 1n) / 2n }
}

const states = new WeakMap()
class Exchange {
  constructor(name, namedGroup) {
    if (namedGroup && typeof name !== 'string') invalid('group')
    const group = typeof name === 'string' ? name.toLowerCase() : name
    const params = typeof group === 'string' ? DHGroups[group] : group
    if (!params || typeof params.p !== 'bigint') invalid('group', 'ERR_CRYPTO_UNKNOWN_DH_GROUP')
    const { p, g } = params
    // 未命中命名组时让提供程序校验完整参数，失败不切换到未经校验的路径。
    const dh = DH(group)
    states.set(this, { dh, prime: numberToVarBytesBE(p), generator: numberToVarBytesBE(g) })
    Object.defineProperty(this, 'verifyError', { value: 0, enumerable: true })
  }
  getPrime(encoding) {
    return output(states.get(this).prime, encoding)
  }
  getGenerator(encoding) {
    return output(states.get(this).generator, encoding)
  }
  getPublicKey(encoding) {
    return integerKey(states.get(this).publicKey, encoding)
  }
  getPrivateKey(encoding) {
    return integerKey(states.get(this).privateKey, encoding)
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
    const bytes = integerKey(binary(peer, inputEncoding))
    if (bytes.length > state.prime.length) invalid('peer key', 'ERR_CRYPTO_INVALID_KEYLEN')
    const fixed = Buffer.alloc(state.prime.length)
    fixed.set(bytes, fixed.length - bytes.length)
    return output(state.dh.getSharedSecret(state.privateKey, fixed), outputEncoding)
  }
}

function DiffieHellmanGroup(name) {
  return Reflect.construct(Exchange, [name, true], new.target ?? DiffieHellmanGroup)
}

function DiffieHellman(prime, encoding, generator, generatorEncoding) {
  const group = groupOf(prime, encoding, generator, generatorEncoding)
  return Reflect.construct(Exchange, [group, false], new.target ?? DiffieHellman)
}

// 两个原型各自拥有同一组方法，命名组没有设置密钥的入口。
for (const key of ['generateKeys', 'computeSecret', 'getPrime', 'getGenerator', 'getPublicKey', 'getPrivateKey']) {
  const method = Exchange.prototype[key]
  Object.defineProperty(method, 'name', { value: 'dh' + key[0].toUpperCase() + key.slice(1) })
  DiffieHellman.prototype[key] = DiffieHellmanGroup.prototype[key] = method
}
DiffieHellman.prototype.setPublicKey = function setPublicKey(key, encoding) {
  states.get(this).publicKey = Buffer.from(binary(key, encoding))
  return this
}
DiffieHellman.prototype.setPrivateKey = function setPrivateKey(key, encoding) {
  const state = states.get(this)
  const data = integerKey(binary(key, encoding))
  if (!data.length || data.length > state.prime.length) invalid('private key', 'ERR_CRYPTO_INVALID_KEYLEN')
  const fixed = Buffer.alloc(state.prime.length)
  fixed.set(data, fixed.length - data.length)
  state.dh.getPublicKey(fixed)
  state.privateKey = fixed
  return this
}

function group(name) {
  return new DiffieHellmanGroup(name)
}

function validateOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options')
}

function unsigned(input, field) {
  if (typeof input === 'bigint') {
    if (input < 0n) invalid(field, 'ERR_OUT_OF_RANGE')
    return input
  }
  if (typeof input === 'string') invalid(field)
  const bytes = binary(input)
  return bytes.length ? bytesToNumber(bytes) : 0n
}

function primeOptions(size, options = {}) {
  if (typeof size !== 'number') invalid('size')
  if (!Number.isInteger(size) || size < 1 || size > 0x7fffffff) invalid('size', 'ERR_OUT_OF_RANGE')
  validateOptions(options)
  const { safe = false, bigint = false, add, rem } = options
  if (typeof safe !== 'boolean') invalid('safe')
  if (typeof bigint !== 'boolean') invalid('bigint')
  const step = add === undefined ? undefined : unsigned(add, 'add')
  const residue = rem === undefined ? undefined : unsigned(rem, 'rem')
  if (step !== undefined && step.toString(2).length > size) invalid('add', 'ERR_OUT_OF_RANGE')
  if (step !== undefined && residue !== undefined && residue >= step) invalid('rem', 'ERR_OUT_OF_RANGE')
  return { size, safe, bigint, step, residue }
}

// 从请求的位数和余数中等概率选择未检查的候选，素性和安全素数检查交给同一密码库。
function constrainedPrime({ size, safe, step, residue }, randomBytes) {
  if (step === 0n) throw new Error('Division by zero')
  let offset = step === undefined || residue === undefined ? (safe ? 3n : 1n) : residue
  step ??= safe ? 4n : 2n
  if (step % 2n) {
    if (!(offset % 2n)) offset += step
    step *= 2n
  }
  const min = 1n << BigInt(size - 1)
  const first = min + ((offset - min) % step + step) % step
  const maximum = min * 2n - 1n
  const test = safe ? isProbablySafePrime : isProbablePrime
  const divisor = gcd(step, offset)
  if (divisor > 1n) {
    if (first === divisor && first <= maximum && test(first, 64, randomBytes)) return first
    throw new Error('The requested residue does not admit a prime')
  }
  if (safe && size > 3 && (gcd(step, offset - 1n) > 2n || (step % 4n === 0n && offset % 4n !== 3n))) {
    if (first <= maximum && test(first, 64, randomBytes)) return first
    throw new Error('The requested residue does not admit a safe prime')
  }
  const remaining = new Map()
  let count = first <= maximum ? (maximum - first) / step + 1n : 0n
  while (count) {
    const index = count === 1n ? 0n : randBetween(count - 1n, 0n)
    const value = first + (remaining.get(index) ?? index) * step
    if (test(value, 64, randomBytes)) return value
    count--
    if (index !== count) remaining.set(index, remaining.get(count) ?? count)
    remaining.delete(count)
  }
  throw new Error('No prime satisfies the requested options')
}

function asynchronous(prepare, run) {
  return (input, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') invalid('callback')
    const task = prepare(input, options)
    Promise.resolve().then(() => run(task)).then(value => callback(undefined, value), callback)
  }
}

export function dhMethods(randomBytes, withEntropy) {
  constructorNames({ DiffieHellman, DiffieHellmanGroup })
  function check(candidate, options = {}) {
    const value = unsigned(candidate, 'candidate')
    validateOptions(options)
    const { checks = 0 } = options
    if (typeof checks !== 'number') invalid('checks')
    if (!Number.isInteger(checks) || checks < 0 || checks > 0x7fffffff) invalid('checks', 'ERR_OUT_OF_RANGE')
    return () => isProbablePrime(value, Math.max(64, checks), randomBytes)
  }
  function generate(size, options) {
    const parameters = primeOptions(size, options)
    return () => {
      if (size === 1 || (parameters.safe && (size === 2 || size === 4))) throw new Error('bits too small')
      const value = parameters.safe || parameters.step !== undefined ? constrainedPrime(parameters, randomBytes) : primeSync(size, 64)
      return parameters.bigint ? value : Uint8Array.from(numberToVarBytesBE(value)).buffer
    }
  }
  const checkAsync = asynchronous(check, withEntropy)
  function checkPrime(input, options = undefined, callback) {
    checkAsync(input, options, callback)
  }
  function checkPrimeSync(input, options = undefined) {
    return check(input, options)()
  }
  function generatePrimeSync(size, options = undefined) {
    return generate(size, options)()
  }
  function createDiffieHellman(prime, encoding, generator, generatorEncoding) {
    return new DiffieHellman(prime, encoding, generator, generatorEncoding)
  }
  function prepareExchange(...args) {
    return withEntropy(() => createDiffieHellman(...args))
  }
  alternateCall(checkPrimeSync, (input, options) => withEntropy(check(input, options)))
  alternateCall(generatePrimeSync, (size, options) => withEntropy(generate(size, options)))
  alternateCall(createDiffieHellman, prepareExchange)
  alternateCall(DiffieHellman, prepareExchange)
  return {
    DiffieHellman, DiffieHellmanGroup, getDiffieHellman: group, createDiffieHellmanGroup: group,
    createDiffieHellman,
    checkPrimeSync, checkPrime,
    generatePrimeSync, generatePrime: asynchronous(generate, withEntropy),
  }
}
