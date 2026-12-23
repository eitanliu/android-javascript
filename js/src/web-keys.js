const records = new WeakMap()
const permission = Symbol()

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

export class CryptoKey {
  constructor(token, state) {
    if (token !== permission) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
    records.set(this, state)
  }
  get [Symbol.toStringTag]() {
    return 'CryptoKey'
  }
  get type() {
    return records.get(this).key.type
  }
  get extractable() {
    return records.get(this).extractable
  }
  get usages() {
    return records.get(this).usages.slice()
  }
  get algorithm() {
    const { algorithm } = records.get(this)
    const result = { ...algorithm }
    if (algorithm.hash) result.hash = { ...algorithm.hash }
    if (algorithm.publicExponent) result.publicExponent = algorithm.publicExponent.slice()
    return result
  }
}

export function asCryptoKey(key, options, extractable, usages) {
  const name = nameOf(options)
  const algorithm = { name }
  const secret = key.type === 'secret'
  const publicKey = key.type === 'public'
  let allowed
  if (secret && (name === 'AES-GCM' || name === 'HMAC')) {
    algorithm.length = key.symmetricKeySize * 8
    if (name === 'AES-GCM') {
      if (![128, 192, 256].includes(algorithm.length)) fail('DataError', 0, 'Invalid AES key length')
      allowed = ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']
    } else {
      algorithm.hash = hashOf(options)
      allowed = ['sign', 'verify']
    }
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
    generateKeySync, generateKeyPairSync } = crypto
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
    const encrypt = operation === 'encrypt'
    const content = bytes(data)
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
  return {
    async generateKey(options, extractable, usages) {
      const name = nameOf(options)
      if (name === 'HMAC' || name === 'AES-GCM') {
        const length = name === 'AES-GCM' ? options.length
          : options.length ?? (['SHA-384', 'SHA-512'].includes(hashOf(options).name) ? 1024 : 512)
        const secret = generateKeySync(name === 'HMAC' ? 'hmac' : 'aes', { length })
        return asCryptoKey(secret, options, extractable, usages)
      }
      const curves = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' }
      const ec = name === 'ECDSA' || name === 'ECDH'
      if (!ec && name !== 'Ed25519' && name !== 'X25519') fail('NotSupportedError', 9, 'Unsupported key generation')
      const pair = ec ? generateKeyPairSync('ec', { namedCurve: curves[options.namedCurve] })
        : generateKeyPairSync(name.toLowerCase())
      return {
        publicKey: asCryptoKey(pair.publicKey, options, true, usages.filter(usage => usage === 'verify')),
        privateKey: asCryptoKey(pair.privateKey, options, extractable, usages.filter(usage => usage !== 'verify')),
      }
    },
    async importKey(format, data, algorithm, extractable, usages) {
      let key
      if (format === 'jwk') {
        if (data.ext === false && extractable || data.key_ops && usages.some(usage => !data.key_ops.includes(usage))) {
          fail('DataError', 0, 'Incompatible JWK permissions')
        }
        if (data.kty === 'oct') key = createSecretKey(Buffer.from(data.k, 'base64url'))
        else key = (data.d || data.priv ? createPrivateKey : createPublicKey)({ key: data, format })
      } else if (format === 'raw') key = createSecretKey(bytes(data))
      else if (format === 'spki' || format === 'pkcs8') {
        key = (format === 'spki' ? createPublicKey : createPrivateKey)({ key: bytes(data), type: format, format: 'der' })
      } else fail('NotSupportedError', 9, 'Unsupported key format')
      return asCryptoKey(key, algorithm, extractable, usages)
    },
    async exportKey(format, input) {
      const key = nodeKey(input)
      if (format === 'jwk') {
        const jwk = { ...key.export({ format }), key_ops: input.usages, ext: true }
        if (input.algorithm.name === 'AES-GCM') jwk.alg = 'A' + input.algorithm.length + 'GCM'
        if (input.algorithm.name === 'HMAC') jwk.alg = 'HS' + input.algorithm.hash.name.slice(4)
        return jwk
      }
      if (format === 'raw' && key.type !== 'private') return Uint8Array.from(key.export({ format })).buffer
      if (format === 'spki' || format === 'pkcs8') {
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
    async deriveBits(options, input, length) {
      const { key, algorithm } = authorized(input, 'deriveBits', options)
      const peer = records.get(options.public)
      if (!peer || peer.key.type !== 'public' || peer.algorithm.name !== algorithm.name ||
          peer.algorithm.namedCurve !== algorithm.namedCurve) fail('InvalidAccessError', 15, 'Incompatible public key')
      const secret = diffieHellman({ privateKey: key, publicKey: peer.key })
      const bits = length ?? secret.length * 8
      if (!Number.isInteger(bits) || bits < 0 || bits % 8 || bits > secret.length * 8) fail('OperationError', 0, 'Invalid output size')
      return Uint8Array.from(secret.subarray(0, bits / 8)).buffer
    },
  }
}
