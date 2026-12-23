import { md5, sha1 } from '@noble/hashes/legacy.js'
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { hmac } from '@noble/hashes/hmac.js'
import { pbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { gcm } from '@noble/ciphers/aes.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { compare } from '@stablelib/constant-time'
import { v4 } from 'uuid'

const hashes = new Map(Object.entries({ md5, sha1, sha256, sha384, sha512 }))
const ciphers = new Map([['aes-128-gcm', 16], ['aes-192-gcm', 24], ['aes-256-gcm', 32]])

function hashFor(name) {
  const hash = hashes.get(name.toLowerCase().replace('-', ''))
  if (!hash) throw new Error('Unsupported digest: ' + name)
  return hash
}

function bytes(input, encoding) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  return Buffer.from(input, encoding)
}

function output(raw, encoding) {
  const value = Buffer.from(raw)
  return encoding ? value.toString(encoding) : value
}

function digest(state) {
  return {
    update(input, encoding) {
      state.update(bytes(input, encoding))
      return this
    },
    copy() {
      return digest(state.clone())
    },
    digest(encoding) {
      return output(state.digest(), encoding)
    },
  }
}

// 使用一次性认证加解密接口，只有 final 成功后才返回结果。
function cipher(decrypt, algorithm, key, iv, options = {}) {
  const length = ciphers.get(algorithm.toLowerCase())
  if (!length || bytes(key).length !== length) throw new TypeError('Unsupported cipher or key size')
  if ((options.authTagLength ?? 16) !== 16) throw new RangeError('Expected a 16-byte tag')
  const secret = Buffer.from(bytes(key))
  const nonce = Buffer.from(bytes(iv))
  let aad
  let tag
  let done = false
  const parts = []
  return {
    setAAD(value) {
      if (done || parts.length) throw new Error('AAD must precede data')
      aad = Buffer.from(bytes(value))
      return this
    },
    setAuthTag(value) {
      if (!decrypt || done || tag || bytes(value).length !== 16) throw new Error('Invalid authentication tag')
      tag = Buffer.from(bytes(value))
      return this
    },
    getAuthTag() {
      if (decrypt || !tag) throw new Error('No authentication tag')
      return Buffer.from(tag)
    },
    update(input, encoding, resultEncoding) {
      if (done) throw new Error('Cipher finalized')
      parts.push(Buffer.from(bytes(input, encoding)))
      return resultEncoding ? '' : Buffer.alloc(0)
    },
    final(encoding) {
      if (done) throw new Error('Cipher finalized')
      done = true
      try {
        const operation = gcm(secret, nonce, aad)
        if (decrypt) {
          if (!tag) throw new Error('Authentication tag required')
          return output(operation.decrypt(Buffer.concat([...parts, tag])), encoding)
        }
        const result = operation.encrypt(Buffer.concat(parts))
        tag = result.slice(-16)
        return output(result.subarray(0, -16), encoding)
      } finally {
        secret.fill(0)
        parts.length = 0
      }
    },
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

  return {
    webcrypto, subtle: webcrypto.subtle,
    randomBytes, randomUUID: webcrypto.randomUUID, getRandomValues: webcrypto.getRandomValues,
    randomFillSync: fill,
    randomFill(target, ...args) {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Expected a callback')
      fill(target, args[0], args[1], callback)
    },
    getHashes: () => [...hashes.keys()],
    createHash: name => digest(hashFor(name).create()),
    createHmac: (name, key) => digest(hmac.create(hashFor(name), bytes(key))),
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
    createCipheriv: cipher.bind(null, false),
    createDecipheriv: cipher.bind(null, true),
    getCurves: () => ['ed25519'],
    generateKeyPairSync(type) {
      if (type !== 'ed25519') throw new TypeError('Only ed25519 is supported')
      const pair = ed25519.keygen(randomBytes(32))
      return { publicKey: Buffer.from(pair.publicKey), privateKey: Buffer.from(pair.secretKey) }
    },
    sign(algorithm, data, key) {
      if (algorithm != null) throw new TypeError('Use null for ed25519')
      return Buffer.from(ed25519.sign(bytes(data), bytes(key)))
    },
    verify(algorithm, data, key, signature) {
      if (algorithm != null) throw new TypeError('Use null for ed25519')
      return ed25519.verify(bytes(signature), bytes(data), bytes(key), { zip215: false })
    },
  }
}
