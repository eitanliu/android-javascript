import { aeskw } from '@noble/ciphers/aes.js'
import { kems } from './kem'
import { inspect } from 'node-inspect-extracted'

const records = new WeakMap()
const permission = Symbol()
const aes = new Set(['AES-GCM', 'AES-KW'])
const curves = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' }

function fail(name, code, message) {
  throw Object.assign(new Error(message), { name, code })
}

function nameOf(algorithm) {
  const value = typeof algorithm === 'string' ? algorithm : algorithm?.name
  if (typeof value !== 'string') throw Object.assign(new TypeError('Expected an algorithm name'), { code: 'ERR_INVALID_ARG_TYPE' })
  const name = value.toUpperCase()
  return ({ ED25519: 'Ed25519', 'RSASSA-PKCS1-V1_5': 'RSASSA-PKCS1-v1_5' })[name] ?? name
}

function hashOf(algorithm) {
  if (!algorithm.hash) throw Object.assign(new TypeError('Missing hash'), { code: 'ERR_MISSING_OPTION' })
  const name = nameOf(algorithm.hash)
  if (!['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'].includes(name)) fail('NotSupportedError', 9, 'Unsupported digest')
  return { name }
}

function bytes(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  throw Object.assign(new TypeError('Expected a buffer source'), { code: 'ERR_INVALID_ARG_TYPE' })
}

function secretLength(options) {
  const name = nameOf(options)
  if (aes.has(name)) {
    if (![128, 192, 256].includes(options.length)) fail('OperationError', 0, 'Invalid AES key length')
    return options.length
  }
  if (name === 'HMAC') {
    const length = options.length ?? (['SHA-384', 'SHA-512'].includes(hashOf(options).name) ? 1024 : 512)
    if (!Number.isInteger(length) || length < 1 || length % 8) fail('OperationError', 0, 'Invalid HMAC length')
    return length
  }
  fail('NotSupportedError', 9, 'Unsupported derived key type')
}

function keyState(key) {
  const state = records.get(key)
  if (!state) throw Object.assign(new TypeError('Value of "this" must be of type CryptoKey'), { code: 'ERR_INVALID_THIS' })
  return state
}

export class CryptoKey {
  constructor(token = undefined, state) {
    if (token !== permission) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
    records.set(this, state)
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[CryptoKey]', 'special') ?? this
    const { key, extractable, algorithm, usages } = keyState(this)
    const child = { ...options, depth: options.depth == null ? null : options.depth - 1 }
    return 'CryptoKey ' + inspect({ type: key.type, extractable, algorithm, usages }, child)
  }
  get type() {
    return keyState(this).key.type
  }
  get extractable() {
    return keyState(this).extractable
  }
  get algorithm() {
    const state = keyState(this)
    if (state.publicAlgorithm) return state.publicAlgorithm
    const { algorithm } = state
    const result = { ...algorithm }
    if (algorithm.hash) result.hash = { ...algorithm.hash }
    if (algorithm.publicExponent) result.publicExponent = algorithm.publicExponent.slice()
    // 重复读取返回同一公开对象。操作授权和导出始终使用独立的内部记录。
    state.publicAlgorithm = result
    return result
  }
  get usages() {
    const state = keyState(this)
    return state.publicUsages ??= state.usages.slice()
  }
}

for (const name of ['type', 'extractable', 'algorithm', 'usages']) {
  Object.defineProperty(CryptoKey.prototype, name, { enumerable: true })
}

export function asCryptoKey(key, options, extractable, usages) {
  const name = nameOf(options)
  const algorithm = { name }
  const secret = key.type === 'secret'
  const publicKey = key.type === 'public'
  let allowed
  if (secret && (aes.has(name) || name === 'HMAC')) {
    algorithm.length = key.symmetricKeySize * 8
    if (aes.has(name)) {
      if (![128, 192, 256].includes(algorithm.length)) fail('DataError', 0, 'Invalid AES key length')
      allowed = name === 'AES-KW' ? ['wrapKey', 'unwrapKey'] : ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
    } else {
      if (!algorithm.length) fail('DataError', 0, 'Empty HMAC key')
      algorithm.hash = hashOf(options)
      allowed = ['sign', 'verify']
    }
  } else if (secret && (name === 'HKDF' || name === 'PBKDF2')) {
    if (extractable) fail('SyntaxError', 12, 'Base key must not be extractable')
    allowed = ['deriveKey', 'deriveBits']
  } else if (kems.has(name.toLowerCase()) && key.asymmetricKeyType === name.toLowerCase()) {
    allowed = publicKey ? ['encapsulateBits', 'encapsulateKey'] : ['decapsulateBits', 'decapsulateKey']
  } else if (name === 'Ed25519' && key.asymmetricKeyType === 'ed25519') {
    allowed = publicKey ? ['verify'] : ['sign']
  } else if (name === 'X25519' && key.asymmetricKeyType === 'x25519') {
    allowed = publicKey ? [] : ['deriveKey', 'deriveBits']
  } else if (['ECDSA', 'ECDH'].includes(name) && key.asymmetricKeyType === 'ec') {
    algorithm.namedCurve = key.export({ format: 'jwk' }).crv
    if (options.namedCurve !== algorithm.namedCurve) fail('DataError', 0, 'Curve does not match key')
    allowed = name === 'ECDSA' ? (publicKey ? ['verify'] : ['sign']) : (publicKey ? [] : ['deriveKey', 'deriveBits'])
  } else if (['RSA-OAEP', 'RSASSA-PKCS1-v1_5'].includes(name) && key.asymmetricKeyType === 'rsa') {
    algorithm.hash = hashOf(options)
    algorithm.modulusLength = key.asymmetricKeyDetails.modulusLength
    algorithm.publicExponent = Uint8Array.from(Buffer.from(key.export({ format: 'jwk' }).e, 'base64url'))
    allowed = name === 'RSA-OAEP' ? (publicKey ? ['encrypt', 'wrapKey'] : ['decrypt', 'unwrapKey'])
      : (publicKey ? ['verify'] : ['sign'])
  } else fail('NotSupportedError', 9, 'Unsupported key algorithm')
  if (!Array.isArray(usages)) throw Object.assign(new TypeError('Expected key usages'), { code: 'ERR_INVALID_ARG_TYPE' })
  if ((!publicKey && !usages.length) || usages.some(usage => !allowed.includes(usage))) {
    fail('SyntaxError', 12, 'Invalid key usages')
  }
  return new CryptoKey(permission, { key, algorithm, extractable: !!extractable, usages: [...usages] })
}

export function nodeKey(value) {
  const state = records.get(value)
  if (!state) throw Object.assign(new TypeError('Expected a CryptoKey'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!state.extractable) fail('InvalidAccessError', 15, 'Key is not extractable')
  return state.key
}

function authorized(input, operation, options) {
  const state = records.get(input)
  if (!state || state.algorithm.name !== nameOf(options) || !state.usages.includes(operation)) {
    fail('InvalidAccessError', 15, 'Key usage not permitted')
  }
  return state
}

export function webKeyMethods(crypto) {
  const { createSecretKey, createPublicKey, createPrivateKey, createHmac, sign, verify,
    publicEncrypt, privateDecrypt, createCipheriv, createDecipheriv, timingSafeEqual, diffieHellman,
    generateKeySync, generateKeyPairSync, encapsulate, decapsulate, hkdfSync, pbkdf2 } = crypto
  function signed(data, input, options, signature) {
    const { algorithm, key } = authorized(input, signature ? 'verify' : 'sign', options)
    const message = bytes(data)
    if (algorithm.name === 'HMAC') {
      const tag = createHmac(algorithm.hash.name, key).update(message).digest()
      if (!signature) return Uint8Array.from(tag).buffer
      return tag.length === signature.length && timingSafeEqual(tag, signature)
    }
    const ec = algorithm.name === 'ECDSA'
    const selected = ec ? { key, dsaEncoding: 'ieee-p1363' } : key
    const digest = ec ? hashOf(options).name : algorithm.hash?.name ?? null
    if (signature) return verify(digest, message, selected, signature)
    return Uint8Array.from(sign(digest, message, selected)).buffer
  }
  function crypt(operation, options, input, data) {
    const { algorithm, key } = authorized(input, operation, options)
    const encrypt = operation === 'encrypt' || operation === 'wrapKey'
    const content = bytes(data)
    if (algorithm.name === 'AES-KW') {
      const secret = key.export()
      try {
        const cipher = aeskw(secret)
        return Uint8Array.from(encrypt ? cipher.encrypt(content) : cipher.decrypt(content)).buffer
      } catch {
        fail('OperationError', 0, 'Key wrapping failed')
      } finally {
        secret.fill(0)
      }
    }
    if (algorithm.name === 'RSA-OAEP') {
      const result = (encrypt ? publicEncrypt : privateDecrypt)({
        key, oaepLabel: options.label, oaepHash: algorithm.hash.name,
      }, content)
      return Uint8Array.from(result).buffer
    }
    if ((options.tagLength ?? 128) !== 128) fail('OperationError', 0, 'Expected a 128-bit tag')
    const cipher = (encrypt ? createCipheriv : createDecipheriv)('aes-' + algorithm.length + '-gcm', key, bytes(options.iv))
    if (options.additionalData) cipher.setAAD(bytes(options.additionalData))
    if (!encrypt) cipher.setAuthTag(content.subarray(-16))
    const output = [cipher.update(encrypt ? content : content.subarray(0, -16)), cipher.final()]
    if (encrypt) output.push(cipher.getAuthTag())
    return Uint8Array.from(Buffer.concat(output)).buffer
  }
  async function derive(options, input, length, usage) {
    const { key, algorithm } = authorized(input, usage, options)
    if (algorithm.name === 'HKDF' || algorithm.name === 'PBKDF2') {
      if (!Number.isInteger(length) || length <= 0 || length % 8 || length > 0xffffffff) {
        fail('OperationError', 0, 'Invalid output size')
      }
      const hash = hashOf(options).name
      const salt = bytes(options.salt)
      if (algorithm.name === 'HKDF') {
        const info = bytes(options.info)
        try {
          return hkdfSync(hash, key, salt, info, length / 8)
        } catch {
          fail('OperationError', 0, 'Key derivation failed')
        }
      }
      if (!Number.isInteger(options.iterations) || options.iterations < 1) fail('OperationError', 0, 'Invalid iteration count')
      const password = key.export()
      try {
        const result = await new Promise((resolve, reject) => {
          pbkdf2(password, salt, options.iterations, length / 8, hash, (error, data) => error ? reject(error) : resolve(data))
        })
        return Uint8Array.from(result).buffer
      } finally {
        password.fill(0)
      }
    }
    const peer = records.get(options.public)
    if (!peer || peer.key.type !== 'public' || peer.algorithm.name !== algorithm.name ||
        peer.algorithm.namedCurve !== algorithm.namedCurve) fail('InvalidAccessError', 15, 'Incompatible public key')
    const secret = diffieHellman({ privateKey: key, publicKey: peer.key })
    try {
      const bits = length ?? secret.length * 8
      if (!Number.isInteger(bits) || bits < 0 || bits % 8 || bits > secret.length * 8) fail('OperationError', 0, 'Invalid output size')
      return Uint8Array.from(secret.subarray(0, bits / 8)).buffer
    } finally {
      secret.fill(0)
    }
  }

  function sharedKey(data, options, extractable, usages) {
    const raw = bytes(data)
    try {
      return asCryptoKey(createSecretKey(raw), options, extractable, usages)
    } finally {
      raw.fill(0)
    }
  }

  function seal(options, input, usage) {
    const { key } = authorized(input, usage, options)
    const { sharedKey, ciphertext } = encapsulate(key)
    return { sharedKey, ciphertext: Uint8Array.from(ciphertext).buffer }
  }

  function unseal(options, input, ciphertext, usage) {
    const { key } = authorized(input, usage, options)
    const data = bytes(ciphertext)
    try {
      return decapsulate(key, data)
    } catch {
      fail('OperationError', 0, 'Decapsulation failed')
    }
  }

  const methods = {
    async generateKey(options, extractable, usages) {
      const name = nameOf(options)
      if (name === 'HMAC' || aes.has(name)) {
        const length = secretLength(options)
        const secret = generateKeySync(name === 'HMAC' ? 'hmac' : 'aes', { length })
        return asCryptoKey(secret, options, extractable, usages)
      }
      const ec = name === 'ECDSA' || name === 'ECDH'
      if (!ec && name !== 'Ed25519' && name !== 'X25519' && !kems.has(name.toLowerCase())) {
        fail('NotSupportedError', 9, 'Unsupported key generation')
      }
      const pair = ec ? generateKeyPairSync('ec', { namedCurve: curves[options.namedCurve] })
        : generateKeyPairSync(name.toLowerCase())
      const isPublic = usage => ['verify', 'encapsulateKey', 'encapsulateBits'].includes(usage)
      return {
        publicKey: asCryptoKey(pair.publicKey, options, true, usages.filter(isPublic)),
        privateKey: asCryptoKey(pair.privateKey, options, extractable, usages.filter(usage => !isPublic(usage))),
      }
    },
    async getPublicKey(input, usages) {
      const state = records.get(input)
      if (!state) throw Object.assign(new TypeError('Expected a CryptoKey'), { code: 'ERR_INVALID_ARG_TYPE' })
      if (state.key.type === 'secret') fail('NotSupportedError', 9, 'Expected an asymmetric key')
      if (state.key.type !== 'private') fail('InvalidAccessError', 15, 'Expected a private key')
      return asCryptoKey(createPublicKey(state.key), state.algorithm, true, usages)
    },
    async importKey(format, data, algorithm, extractable, usages) {
      let key
      const name = nameOf(algorithm)
      const asymmetricKeyType = name.toLowerCase()
      if (format === 'jwk') {
        if (data.ext === false && extractable || data.key_ops && usages.some(usage => !data.key_ops.includes(usage))) {
          fail('DataError', 0, 'Incompatible JWK permissions')
        }
        if (data.kty === 'oct') {
          const raw = Buffer.from(data.k, 'base64url')
          const alg = aes.has(name) ? 'A' + raw.length * 8 + name.slice(4)
            : name === 'HMAC' ? 'HS' + hashOf(algorithm).name.slice(4) : undefined
          if (!alg || data.alg && data.alg !== alg) fail('DataError', 0, 'Incompatible JWK algorithm')
          key = createSecretKey(raw)
        }
        else key = (data.d || data.priv ? createPrivateKey : createPublicKey)({ key: data, format })
      } else if (kems.has(asymmetricKeyType) && (format === 'raw-public' || format === 'raw-seed')) {
        key = (format === 'raw-public' ? createPublicKey : createPrivateKey)({ key: bytes(data), format, asymmetricKeyType })
      } else if ((name === 'Ed25519' || name === 'X25519') && (format === 'raw' || format === 'raw-public')) {
        const x = bytes(data)
        if (x.length !== 32) fail('DataError', 0, 'Invalid public key')
        key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: name, x: x.toString('base64url') } })
      } else if ((name === 'ECDSA' || name === 'ECDH') && (format === 'raw' || format === 'raw-public')) {
        const point = bytes(data)
        const width = { 'P-256': 32, 'P-384': 48, 'P-521': 66 }[algorithm.namedCurve]
        if (point.length !== 1 + width * 2 || point[0] !== 4) fail('DataError', 0, 'Expected an uncompressed point')
        key = createPublicKey({
          format: 'jwk',
          key: {
            kty: 'EC', crv: algorithm.namedCurve, x: point.subarray(1, 1 + width).toString('base64url'),
            y: point.subarray(1 + width).toString('base64url'),
          },
        })
      } else if ((format === 'raw' || format === 'raw-secret') && !kems.has(asymmetricKeyType)) {
        key = createSecretKey(bytes(data))
      } else if (format === 'spki' || format === 'pkcs8') {
        key = (format === 'spki' ? createPublicKey : createPrivateKey)({ key: bytes(data), type: format, format: 'der' })
      } else fail('NotSupportedError', 9, 'Unsupported key format')
      return asCryptoKey(key, algorithm, extractable, usages)
    },
    async exportKey(format, input) {
      const key = nodeKey(input)
      const { algorithm, usages } = keyState(input)
      const name = algorithm.name
      if (format === 'jwk') {
        const jwk = { key_ops: usages.slice(), ext: true, ...key.export({ format }) }
        if (aes.has(name)) jwk.alg = 'A' + algorithm.length + name.slice(4)
        if (name === 'HMAC') jwk.alg = 'HS' + algorithm.hash.name.slice(4)
        return jwk
      }
      if (kems.has(key.asymmetricKeyType) && (format === 'raw-public' || format === 'raw-seed')) {
        if ((key.type === 'public') !== (format === 'raw-public')) fail('InvalidAccessError', 15, 'Wrong key type')
        return Uint8Array.from(key.export({ format })).buffer
      }
      if (key.type === 'secret' && (format === 'raw' || format === 'raw-secret')) {
        return Uint8Array.from(key.export()).buffer
      }
      if ((format === 'raw' || format === 'raw-public') && ['ec', 'ed25519', 'x25519'].includes(key.asymmetricKeyType)) {
        if (key.type !== 'public') fail('InvalidAccessError', 15, 'Expected a public key')
        return Uint8Array.from(key.export({ format: 'raw' })).buffer
      }
      if (key.type !== 'secret' && (format === 'spki' || format === 'pkcs8')) {
        if ((key.type === 'public') !== (format === 'spki')) fail('InvalidAccessError', 15, 'Wrong key type')
        return Uint8Array.from(key.export({ type: format, format: 'der' })).buffer
      }
      fail('NotSupportedError', 9, 'Unsupported key format')
    },
    async sign(options, input, data) {
      return signed(data, input, options)
    },
    async verify(options, input, signature, data) {
      return signed(data, input, options, bytes(signature))
    },
    async encrypt(options, input, data) {
      return crypt('encrypt', options, input, data)
    },
    async decrypt(options, input, data) {
      return crypt('decrypt', options, input, data)
    },
    deriveBits(options, input, length) {
      return derive(options, input, length, 'deriveBits')
    },
    async deriveKey(options, input, algorithm, extractable, usages) {
      const raw = await derive(options, input, secretLength(algorithm), 'deriveKey')
      return sharedKey(raw, algorithm, extractable, usages)
    },
    async wrapKey(format, input, wrappingKey, options) {
      authorized(wrappingKey, 'wrapKey', options)
      const data = await methods.exportKey(format, input)
      let raw = format === 'jwk' ? Buffer.from(JSON.stringify(data)) : bytes(data)
      if (format === 'jwk' && nameOf(options) === 'AES-KW' && raw.length % 8) {
        raw = Buffer.concat([raw, Buffer.alloc(8 - raw.length % 8, 32)])
      }
      try {
        return crypt('wrapKey', options, wrappingKey, raw)
      } finally {
        raw.fill(0)
      }
    },
    async unwrapKey(format, wrapped, wrappingKey, options, algorithm, extractable, usages) {
      let raw
      try {
        raw = bytes(crypt('unwrapKey', options, wrappingKey, wrapped))
      } catch (error) {
        if (error.name === 'InvalidAccessError' || error instanceof TypeError) throw error
        fail('OperationError', 0, 'Key unwrapping failed')
      }
      try {
        const data = format === 'jwk' ? JSON.parse(raw.toString('utf8')) : raw
        return await methods.importKey(format, data, algorithm, extractable, usages)
      } finally {
        raw.fill(0)
      }
    },
    async encapsulateBits(options, input) {
      const result = seal(options, input, 'encapsulateBits')
      return { sharedKey: Uint8Array.from(result.sharedKey).buffer, ciphertext: result.ciphertext }
    },
    async decapsulateBits(options, input, ciphertext) {
      return Uint8Array.from(unseal(options, input, ciphertext, 'decapsulateBits')).buffer
    },
    async encapsulateKey(options, input, algorithm, extractable, usages) {
      const result = seal(options, input, 'encapsulateKey')
      return { sharedKey: sharedKey(result.sharedKey, algorithm, extractable, usages), ciphertext: result.ciphertext }
    },
    async decapsulateKey(options, input, ciphertext, algorithm, extractable, usages) {
      const raw = unseal(options, input, ciphertext, 'decapsulateKey')
      return sharedKey(raw, algorithm, extractable, usages)
    },
  }
  return methods
}
