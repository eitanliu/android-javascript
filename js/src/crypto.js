import { hashFor, fixedDigest, createState, digestNames } from './digests.mjs'
import { hkdf } from '@noble/hashes/hkdf.js'
import { scrypt, scryptAsync } from '@noble/hashes/scrypt.js'
import { argon2d, argon2i, argon2id, argon2dAsync, argon2iAsync, argon2idAsync } from '@noble/hashes/argon2.js'
import { hmac } from '@noble/hashes/hmac.js'
import { pbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { gcm } from '@noble/ciphers/aes.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { compare } from '@stablelib/constant-time'
import { v4, v7 } from 'uuid'
import { Transform } from '@jspm/core/nodelibs/stream'
import { StringDecoder } from '@jspm/core/nodelibs/string_decoder'
import { library } from './forge'
import { rsaSignature } from './rsa'
import { CryptoKey, webKeyMethods } from './web-keys'
import { keyBytes, keyMethods, KeyObject, Sign, Verify } from './keys'
import { X509Certificate } from './certificates'
import { dhMethods } from './dh'

const ciphers = new Map([['aes-128-gcm', 16], ['aes-192-gcm', 24], ['aes-256-gcm', 32]])

function bytes(input, encoding) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  return Buffer.from(input, encoding)
}

function output(raw, encoding) {
  const value = Buffer.from(raw)
  return encoding && encoding !== 'buffer' ? value.toString(encoding) : value
}

class Hash extends Transform {
  #state
  constructor(name, options, state) {
    super(options)
    this.#state = state ?? createState(name, options?.outputLength)
  }
  update(input, encoding) {
    this.#state.update(bytes(input, encoding))
    return this
  }
  copy(options) {
    return new Hash(undefined, options, this.#state.clone())
  }
  digest(encoding) {
    return output(this.#state.digest(), encoding)
  }
  _transform(input, encoding, done) {
    try {
      this.update(input)
      done()
    } catch (error) {
      done(error)
    }
  }
  _flush(done) {
    done(null, this.digest())
  }
}

class Hmac extends Hash {
  constructor(name, key, options) {
    if (key instanceof KeyObject && key.type !== 'secret') throw new TypeError('Expected a secret key')
    super(undefined, options, hmac.create(fixedDigest(name), keyBytes(key, options?.encoding)))
  }
}

class Mac extends Hmac {
  final(encoding) {
    return this.digest(encoding)
  }
}

function deriveScrypt(async, password, salt, length, options = {}) {
  const params = {
    N: options.N ?? options.cost ?? 16384,
    r: options.r ?? options.blockSize ?? 8,
    p: options.p ?? options.parallelization ?? 1,
    maxmem: Math.min(options.maxmem || 32 * 1024 * 1024, 32 * 1024 * 1024),
    dkLen: length,
  }
  return (async ? scryptAsync : scrypt)(bytes(password), bytes(salt), params)
}

function deriveArgon(async, algorithm, parameters) {
  const algorithms = new Map([['argon2d', [argon2d, argon2dAsync]], ['argon2i', [argon2i, argon2iAsync]], ['argon2id', [argon2id, argon2idAsync]]])
  if (!algorithms.has(algorithm)) throw new TypeError('Invalid Argon2 algorithm')
  const { message, nonce, memory, passes, parallelism, tagLength, secret, associatedData } = parameters
  if (![memory, passes, parallelism, tagLength].every(Number.isSafeInteger)) throw new TypeError('Invalid Argon2 parameters')
  if (memory > 32768 || tagLength > 1024 * 1024) throw new RangeError('Argon2 request exceeds the session budget')
  return algorithms.get(algorithm)[async ? 1 : 0](bytes(message), bytes(nonce), {
    m: memory, p: parallelism, t: passes, dkLen: tagLength,
    key: secret === undefined ? undefined : bytes(secret),
    personalization: associatedData === undefined ? undefined : bytes(associatedData),
  })
}

function invalidState() {
  throw Object.assign(new Error('Invalid state for operation'), { code: 'ERR_CRYPTO_INVALID_STATE' })
}

const authentication = new WeakMap()
class CipherBase extends Transform {
  #secret
  #nonce
  #aad = []
  #encrypted = []
  #decrypt
  #engine
  #decoder
  #started = false
  #finished = false
  constructor(decrypt, algorithm, key, iv, options = {}) {
    super(options)
    if (key instanceof KeyObject) {
      if (key.type !== 'secret') throw new TypeError('Expected a secret key')
      key = keyBytes(key)
    }
    const length = ciphers.get(algorithm.toLowerCase())
    if (!length) throw Object.assign(new Error('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' })
    if (bytes(key).length !== length) throw Object.assign(new RangeError('Invalid key length'), { code: 'ERR_CRYPTO_INVALID_KEYLEN' })
    if ((options.authTagLength ?? 16) !== 16) {
      throw Object.assign(new RangeError('Expected a 16-byte tag'), { code: 'ERR_CRYPTO_INVALID_AUTH_TAG' })
    }
    this.#nonce = Buffer.from(bytes(iv))
    if (this.#nonce.length < 8) throw Object.assign(new TypeError('Invalid IV'), { code: 'ERR_CRYPTO_INVALID_IV' })
    this.#secret = Buffer.from(bytes(key))
    this.#decrypt = decrypt
    authentication.set(this, { finished: false })
  }

  #encryptor() {
    if (!this.#engine) {
      this.#engine = library().cipher.createCipher('AES-GCM', this.#secret.toString('latin1'))
      this.#engine.start({ iv: this.#nonce.toString('latin1'), additionalData: Buffer.concat(this.#aad).toString('latin1') })
    }
    return this.#engine
  }
  setAAD(value) {
    if (this.#finished || this.#started) invalidState()
    this.#aad.push(Buffer.from(bytes(value)))
    return this
  }
  setAutoPadding() {
    // GCM 不使用块填充。与原生一致，结束前可链式调用。
    if (this.#finished) invalidState()
    return this
  }
  #format(data, encoding, final) {
    if (!encoding || encoding === 'buffer') return data
    this.#decoder ??= new StringDecoder(encoding)
    return final ? this.#decoder.end(data) : this.#decoder.write(data)
  }
  update(input, encoding, resultEncoding) {
    if (this.#finished) invalidState()
    const data = Buffer.from(bytes(input, encoding))
    this.#started = true
    if (this.#decrypt) {
      // 认证通过前不交付明文。
      this.#encrypted.push(data)
      return this.#format(Buffer.alloc(0), resultEncoding, false)
    }
    const engine = this.#encryptor()
    engine.update(library().util.createBuffer(data.toString('latin1')))
    return this.#format(Buffer.from(engine.output.getBytes(), 'latin1'), resultEncoding, false)
  }
  final(encoding) {
    if (this.#finished) invalidState()
    this.#finished = true
    const state = authentication.get(this)
    state.finished = true
    try {
      if (this.#decrypt) {
        if (!state.tag) invalidState()
        const operation = gcm(this.#secret, this.#nonce, Buffer.concat(this.#aad))
        const data = operation.decrypt(Buffer.concat([...this.#encrypted, state.tag]))
        return this.#format(Buffer.from(data), encoding, true)
      }
      const engine = this.#encryptor()
      if (!engine.finish()) invalidState()
      state.tag = Buffer.from(engine.mode.tag.getBytes(), 'latin1')
      return this.#format(Buffer.from(engine.output.getBytes(), 'latin1'), encoding, true)
    } finally {
      this.#secret.fill(0)
      this.#engine = undefined
      this.#encrypted.length = 0
      this.#aad.length = 0
    }
  }
  _transform(input, encoding, done) {
    try {
      done(null, this.update(input))
    } catch (error) {
      done(error)
    }
  }
  _flush(done) {
    try {
      done(null, this.final())
    } catch (error) {
      done(error)
    }
  }
}

class Cipheriv extends CipherBase {
  constructor(...args) {
    super(false, ...args)
  }
  getAuthTag() {
    const tag = authentication.get(this)?.tag
    if (!tag) invalidState()
    return Buffer.from(tag)
  }
}

class Decipheriv extends CipherBase {
  constructor(...args) {
    super(true, ...args)
  }
  setAuthTag(value) {
    const state = authentication.get(this)
    if (state.finished || state.tag) invalidState()
    if (bytes(value).length !== 16) throw Object.assign(new RangeError('Invalid tag length'), { code: 'ERR_CRYPTO_INVALID_AUTH_TAG' })
    state.tag = Buffer.from(bytes(value))
    return this
  }
}

function callbackResult(promise, callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a callback')
  promise.then(value => callback(null, value), error => callback(error))
}

export async function cryptoModule(request) {
  // 同步 API 只消费系统提供的随机字节。耗尽时拒绝请求，不使用伪随机回退。
  const refill = async size => Buffer.from(await request('random', [size]).promise, 'base64')
  const capacity = 65536
  let pool = await refill(capacity)
  let replenishing = false
  function randomBytes(size, callback) {
    if (!Number.isSafeInteger(size) || size < 0 || size > 1024 * 1024) throw new RangeError('Invalid size')
    if (callback !== undefined) return callbackResult(refill(size), callback)
    if (size > pool.length) throw new RangeError('Random pool exhausted; use the callback API')
    const result = Buffer.from(pool.subarray(0, size))
    pool.fill(0, 0, size)
    pool = pool.subarray(size)
    if (pool.length < capacity / 2 && !replenishing) {
      replenishing = true
      refill(capacity).then(next => {
        pool = next
      }, () => {
        // 下一次读取仍必须经过配额检查。
      }).finally(() => { replenishing = false })
    }
    return result
  }

  function fill(target, offset = 0, size = target.byteLength - offset, callback) {
    const view = bytes(target)
    if (!Number.isInteger(offset) || !Number.isInteger(size) || offset < 0 || size < 0 || offset + size > view.length) {
      throw new RangeError('Invalid byte range')
    }
    if (callback) {
      return callbackResult(refill(size).then(data => {
        view.set(data, offset)
        return target
      }), callback)
    }
    view.set(randomBytes(size), offset)
    return target
  }

  const webcrypto = {
    randomUUID: () => v4({ random: randomBytes(16) }),
    getRandomValues(target) {
      if (!ArrayBuffer.isView(target) || !/^(?:Uint|Int|BigUint|BigInt)\d+(?:Clamped)?Array$/.test(target.constructor.name)) {
        throw new TypeError('Expected an integer typed array')
      }
      if (target.byteLength > capacity) throw new RangeError('Quota exceeded')
      return fill(target)
    },
    subtle: {
      async digest(algorithm, data) {
        const name = algorithm.name ?? algorithm
        if (!/^SHA-(1|256|384|512)$/i.test(name)) throw new Error('Unsupported digest')
        return hashFor(name)(bytes(data)).buffer
      },
    },
  }

  const api = {
    ...keyMethods(randomBytes),
    ...dhMethods(randomBytes),
    getFips: () => 0,
    setFips(enabled) {
      if (enabled) throw Object.assign(new Error('No FIPS provider in this isolate'), { code: 'ERR_CRYPTO_FIPS_UNAVAILABLE' })
    },
    secureHeapUsed: () => ({ total: 0, used: 0, min: 2, utilization: NaN }),
    webcrypto, subtle: webcrypto.subtle,
    randomBytes, randomUUID: webcrypto.randomUUID, getRandomValues: webcrypto.getRandomValues,
    randomUUIDv7: () => v7({ random: randomBytes(16) }),
    rng: randomBytes, prng: randomBytes, pseudoRandomBytes: randomBytes,
    randomInt(min, max, callback) {
      if (max === undefined || typeof max === 'function') {
        callback = max
        max = min
        min = 0
      }
      const range = max - min
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || range <= 0 || range >= 2 ** 48) {
        throw new RangeError('Invalid random integer range')
      }
      const bound = 2 ** 48 - (2 ** 48 % range)
      const draw = () => {
        let n
        do {
          n = randomBytes(6).readUIntBE(0, 6)
        } while (n >= bound)
        return min + n % range
      }
      if (callback) return callbackResult(Promise.resolve().then(draw), callback)
      return draw()
    },
    randomFillSync: fill,
    randomFill(target, ...args) {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Expected a callback')
      fill(target, args[0], args[1], callback)
    },
    getHashes: () => digestNames.slice(),
    Hash, Hmac, Cipheriv, Decipheriv, X509Certificate,
    hash(name, input, encoding = 'hex') {
      return new Hash(name, typeof encoding === 'object' ? encoding : undefined)
        .update(input).digest(typeof encoding === 'string' ? encoding : encoding.outputEncoding ?? 'hex')
    },
    createHash: (name, options) => new Hash(name, options),
    createHmac: (name, key, options) => new Hmac(name, key, options),
    getMacs: () => ['hmac'],
    createMac(name, key, options) {
      if (name.toLowerCase() !== 'hmac') throw new Error('Unsupported MAC')
      return new Mac(options.digest, key, options)
    },
    hkdfSync: (name, key, salt, info, length) =>
      hkdf(hashFor(name), keyBytes(key), bytes(salt), bytes(info), length).buffer,
    hkdf(name, key, salt, info, length, callback) {
      callbackResult(Promise.resolve().then(() =>
        hkdf(hashFor(name), keyBytes(key), bytes(salt), bytes(info), length).buffer), callback)
    },
    scryptSync: (password, salt, length, options) =>
      Buffer.from(deriveScrypt(false, password, salt, length, options)),
    scrypt(password, salt, length, options, callback) {
      if (typeof options === 'function') {
        callback = options
        options = undefined
      }
      callbackResult(deriveScrypt(true, password, salt, length, options).then(data => Buffer.from(data)), callback)
    },
    argon2Sync: (name, params) => Buffer.from(deriveArgon(false, name, params)),
    argon2(name, params, callback) {
      callbackResult(deriveArgon(true, name, params).then(data => Buffer.from(data)), callback)
    },
    pbkdf2Sync: (password, salt, count, length, name) =>
      Buffer.from(pbkdf2(hashFor(name), bytes(password), bytes(salt), { c: count, dkLen: length })),
    pbkdf2(password, salt, count, length, name, callback) {
      const task = pbkdf2Async(hashFor(name), bytes(password), bytes(salt), { c: count, dkLen: length })
      callbackResult(task.then(data => Buffer.from(data)), callback)
    },
    timingSafeEqual(a, b) {
      const left = bytes(a)
      const right = bytes(b)
      if (left.length !== right.length) throw new RangeError('Different byte lengths')
      return compare(left, right) === 1
    },
    getCiphers: () => [...ciphers.keys()],
    createCipheriv: (...args) => new Cipheriv(...args),
    createDecipheriv: (...args) => new Decipheriv(...args),
    getCipherInfo(name, options = {}) {
      const keyLength = ciphers.get(name.toLowerCase())
      if (!keyLength || (options.keyLength !== undefined && options.keyLength !== keyLength)) return undefined
      return {
        mode: 'gcm', name: 'id-aes' + keyLength * 8 + '-gcm',
        nid: new Map([[16, 895], [24, 898], [32, 901]]).get(keyLength),
        blockSize: 1, ivLength: options.ivLength ?? 12, keyLength,
      }
    },
    sign(algorithm, data, key, callback) {
      if ((key?.key ?? key)?.asymmetricKeyType === 'rsa') {
        const sign = () => rsaSignature(algorithm, data, key)
        if (callback) return callbackResult(Promise.resolve().then(sign), callback)
        return sign()
      }
      if ((key?.key ?? key)?.asymmetricKeyType === 'ec') {
        const sign = () => new Sign(algorithm).update(data).sign(key)
        if (callback) return callbackResult(Promise.resolve().then(sign), callback)
        return sign()
      }
      if (algorithm != null) throw new TypeError('Use null for ed25519')
      if (key instanceof KeyObject && (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')) {
        throw new TypeError('Expected an Ed25519 private key')
      }
      const sign = () => Buffer.from(ed25519.sign(bytes(data), keyBytes(key)))
      if (callback) return callbackResult(Promise.resolve().then(sign), callback)
      return sign()
    },
    verify(algorithm, data, key, signature, callback) {
      if ((key?.key ?? key)?.asymmetricKeyType === 'rsa') {
        if (signature === undefined) throw Object.assign(new TypeError('Missing signature'), { code: 'ERR_INVALID_ARG_TYPE' })
        const verify = () => rsaSignature(algorithm, data, key, signature)
        if (callback) return callbackResult(Promise.resolve().then(verify), callback)
        return verify()
      }
      if ((key?.key ?? key)?.asymmetricKeyType === 'ec') {
        const verify = () => new Verify(algorithm).update(data).verify(key, signature)
        if (callback) return callbackResult(Promise.resolve().then(verify), callback)
        return verify()
      }
      if (algorithm != null) throw new TypeError('Use null for ed25519')
      if (key instanceof KeyObject && (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519')) {
        throw new TypeError('Expected an Ed25519 public key')
      }
      const verify = () => ed25519.verify(bytes(signature), bytes(data), keyBytes(key), { zip215: false })
      if (callback) return callbackResult(Promise.resolve().then(verify), callback)
      return verify()
    },
  }
  globalThis.CryptoKey ??= CryptoKey
  Object.assign(webcrypto.subtle, webKeyMethods(api))
  return api
}
