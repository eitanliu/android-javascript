import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { x448 } from '@noble/curves/ed448.js'
import { p256, p384, p521 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { compare } from '@stablelib/constant-time'
import { Stream } from '@jspm/core/nodelibs/stream'
import { hashFor } from './digests.mjs'
import { exportKem, importKem, kemMethods, kemPublic, kems } from './kem'
import { exportRsa, importRsa, rsaMethods } from './rsa'
import { decodeKey, encodeKey } from './key-encoding'
import { asCryptoKey, nodeKey } from './web-keys'
import { constructorNames } from './properties'

const curves = new Map([['prime256v1', p256], ['secp384r1', p384], ['secp521r1', p521], ['secp256k1', secp256k1]])
const jwkNames = new Map([['prime256v1', 'P-256'], ['secp384r1', 'P-384'], ['secp521r1', 'P-521'], ['secp256k1', 'secp256k1']])
const pairs = new Map([['ed25519', ed25519], ['x25519', x25519], ['x448', x448]])
const material = new WeakMap()

export function keyBytes(value, encoding) {
  if (material.has(value)) return material.get(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return Buffer.from(value, encoding)
}

function output(data, encoding) {
  const result = Buffer.from(data)
  return encoding ? result.toString(encoding) : result
}

function encodedCurve(name) {
  return name === 'ed25519' ? 'Ed25519' : name.toUpperCase()
}

function curveFor(name) {
  const curve = curves.get(name)
  if (!curve) throw Object.assign(new TypeError('Unsupported curve: ' + name), { code: 'ERR_CRYPTO_INVALID_CURVE' })
  return curve
}

const token = Symbol()
function makeKey(type, bytes, algorithm, details) {
  return new KeyObject(token, type, bytes, algorithm, undefined, details)
}

export class KeyObject {
  #type
  static from(value) {
    const key = nodeKey(value)
    if (key.asymmetricKeyType === 'rsa') return importRsa(key, key.type, makeKey)
    return makeKey(key.type, keyBytes(key), key.asymmetricKeyType, key.asymmetricKeyDetails)
  }
  constructor(permission, type, bytes = undefined, algorithm, namedCurve, details) {
    if (permission !== token) {
      const validType = ['secret', 'private', 'public'].includes(permission)
      throw Object.assign(new TypeError(validType ? 'Invalid key handle' : 'Invalid key type'), {
        code: validType ? 'ERR_INVALID_ARG_TYPE' : 'ERR_INVALID_ARG_VALUE',
      })
    }
    material.set(this, Buffer.from(bytes))
    this.#type = type
    Object.defineProperties(this, {
      asymmetricKeyType: { value: algorithm },
      asymmetricKeyDetails: { value: algorithm ? Object.freeze(details ?? (namedCurve ? { namedCurve } : {})) : undefined },
      symmetricKeySize: { value: type === 'secret' ? bytes.length : undefined },
    })
  }

  get type() {
    if (!material.has(this)) throw Object.assign(new TypeError('Value of "this" must be of type KeyObject'), { code: 'ERR_INVALID_THIS' })
    return this.#type
  }
  toCryptoKey(algorithm, extractable, usages) {
    return asCryptoKey(this, algorithm, extractable, usages)
  }

  equals(other) {
    return this.type === other?.type && this.asymmetricKeyType === other.asymmetricKeyType &&
      this.asymmetricKeyDetails?.namedCurve === other.asymmetricKeyDetails?.namedCurve &&
      !!material.has(other) && compare(keyBytes(this), keyBytes(other)) === 1
  }

  export(options = {}) {
    const raw = keyBytes(this)
    if (this.asymmetricKeyType === 'rsa') return exportRsa(this, options)
    if (this.asymmetricKeyType && ['pem', 'der'].includes(options.format)) {
      return encodeKey(this, raw, options, () => keyBytes(importKey(this, 'public')))
    }
    if (kems.has(this.asymmetricKeyType)) return exportKem(this, raw, options.format)
    if (this.type === 'public' && options.format === 'raw-public' ||
        this.type === 'private' && options.format === 'raw-private') return Buffer.from(raw)
    if (options.format === 'raw' || (this.type === 'secret' && options.format === undefined)) return Buffer.from(raw)
    if (options.format !== 'jwk') throw new Error('Only raw and JWK key formats are supported')
    if (this.type === 'secret') return { kty: 'oct', k: raw.toString('base64url') }
    if (this.asymmetricKeyType === 'ec') {
      const { namedCurve } = this.asymmetricKeyDetails
      const curve = curveFor(namedCurve)
      const point = this.type === 'private' ? curve.getPublicKey(raw, false) : raw
      const width = curve.lengths.secretKey
      const result = {
        kty: 'EC', crv: jwkNames.get(namedCurve),
        x: output(point.subarray(1, 1 + width), 'base64url'),
        y: output(point.subarray(1 + width), 'base64url'),
      }
      if (this.type === 'private') result.d = raw.toString('base64url')
      return result
    }
    const key = this.type === 'private' ? pairs.get(this.asymmetricKeyType).getPublicKey(raw) : raw
    const result = { kty: 'OKP', crv: encodedCurve(this.asymmetricKeyType), x: output(key, 'base64url') }
    if (this.type === 'private') result.d = raw.toString('base64url')
    return result
  }
}

Object.defineProperty(KeyObject.prototype, Symbol.toStringTag, { value: 'KeyObject', configurable: true })

export function importKey(input, type) {
  if (input instanceof KeyObject && type === 'public' && input.type === 'private') {
    if (input.asymmetricKeyType === 'rsa') return importRsa(input, type, makeKey)
    if (kems.has(input.asymmetricKeyType)) {
      return makeKey(type, kemPublic(input.asymmetricKeyType, keyBytes(input)), input.asymmetricKeyType)
    }
    if (input.asymmetricKeyType === 'ec') {
      const { namedCurve } = input.asymmetricKeyDetails
      return new KeyObject(token, 'public', curveFor(namedCurve).getPublicKey(keyBytes(input), false), 'ec', namedCurve)
    }
    const publicBytes = pairs.get(input.asymmetricKeyType).getPublicKey(keyBytes(input))
    return new KeyObject(token, 'public', publicBytes, input.asymmetricKeyType)
  }
  const { key, format } = input
  if (format === 'jwk' && key?.kty === 'RSA') return importRsa(input, type, makeKey)
  if (format === 'pem' || format === 'der' ||
      (!format && (typeof input === 'string' || ArrayBuffer.isView(input) || typeof key === 'string' || ArrayBuffer.isView(key)))) {
    const value = decodeKey(input)
    if (!value) return importRsa(input, type, makeKey)
    const { algorithm, namedCurve, secret, raw, publicKey } = value
    if (kems.has(algorithm)) {
      return importKem({ key: raw, format: secret ? 'raw-seed' : 'raw-public', asymmetricKeyType: algorithm }, type, makeKey)
    }
    if (!secret && type !== 'public') throw new TypeError('Expected a private key')
    if (algorithm === 'ec') {
      const curve = curveFor(namedCurve)
      if (!secret) return new KeyObject(token, type, curve.Point.fromBytes(raw).toBytes(false), algorithm, namedCurve)
      const point = curve.getPublicKey(raw, false)
      if (publicKey && compare(curve.Point.fromBytes(new Uint8Array(publicKey)).toBytes(false), point) !== 1) {
        throw new TypeError('Inconsistent public key')
      }
      return new KeyObject(token, type, type === 'public' ? point : raw, algorithm, namedCurve)
    }
    if (raw.length !== pairs.get(algorithm)?.lengths.secretKey) throw new TypeError('Invalid key length')
    return makeKey(type, secret && type === 'public' ? pairs.get(algorithm).getPublicKey(raw) : raw, algorithm)
  }
  if ((format === 'jwk' && key?.kty === 'AKP') || format === 'raw-public' || format === 'raw-seed') {
    return importKem(input, type, makeKey)
  }
  if (format === 'jwk' && key?.kty === 'EC') {
    const name = [...jwkNames].find(([, crv]) => crv === key.crv)?.[0]
    const curve = curveFor(name)
    const coordinates = [key.x, key.y].map(value => Buffer.from(value, 'base64url'))
    if (coordinates.some(value => value.length !== curve.lengths.secretKey)) throw new TypeError('Invalid coordinates')
    const point = Buffer.concat([Buffer.of(4), ...coordinates])
    if (!curve.utils.isValidPublicKey(point)) throw new TypeError('Invalid public key')
    if (type === 'public') return new KeyObject(token, type, point, 'ec', name)
    const secret = Buffer.from(key.d, 'base64url')
    if (compare(curve.getPublicKey(secret, false), point) !== 1) throw new TypeError('Inconsistent key pair')
    return new KeyObject(token, type, secret, 'ec', name)
  }
  if (format !== 'jwk' || key?.kty !== 'OKP' || !['Ed25519', 'X25519', 'X448'].includes(key.crv)) {
    throw new TypeError('Expected an Ed25519, X25519 or X448 JWK')
  }
  const algorithm = key.crv.toLowerCase()
  const value = Buffer.from(type === 'private' ? key.d : key.x, 'base64url')
  if (value.length !== pairs.get(algorithm).lengths.secretKey) throw new RangeError('Invalid key length')
  if (type === 'private' && key.x && output(pairs.get(algorithm).getPublicKey(value), 'base64url') !== key.x) {
    throw new TypeError('Inconsistent key pair')
  }
  return new KeyObject(token, type, value, algorithm)
}

function initializeWriter(target, algorithm, options) {
  Stream.Writable.call(target, options)
  target.state = hashFor(algorithm).create()
}

export function Sign(algorithm, options) {
  if (!(this instanceof Sign)) return new Sign(algorithm, options)
  initializeWriter(this, algorithm, options)
}

export function Verify(algorithm, options) {
  if (!(this instanceof Verify)) return new Verify(algorithm, options)
  initializeWriter(this, algorithm, options)
}

Sign.prototype._write = Verify.prototype._write = function _write(chunk, encoding, done) {
  try {
    this.update(chunk, encoding)
    done()
  } catch (error) {
    done(error)
  }
}

Sign.prototype.update = Verify.prototype.update = function update(data, encoding) {
  this.state.update(keyBytes(data, encoding))
  return this
}

function signatureKey(input, type) {
  const key = input?.key ?? input
  if (!(key instanceof KeyObject) || key.asymmetricKeyType !== 'ec' || key.type !== type) {
    throw new TypeError('Expected an EC ' + type + ' key')
  }
  const encoding = input.dsaEncoding ?? 'der'
  if (!['der', 'ieee-p1363'].includes(encoding)) throw new TypeError('Invalid signature encoding')
  const format = encoding === 'der' ? 'der' : 'compact'
  return { curve: curveFor(key.asymmetricKeyDetails.namedCurve), bytes: keyBytes(key), options: { prehash: false, format } }
}

Sign.prototype.sign = function sign(input, encoding) {
  const { curve, bytes, options } = signatureKey(input, 'private')
  return output(curve.sign(this.state.digest(), bytes, options), encoding)
}

Verify.prototype.verify = function verify(input, signature, encoding) {
  const { curve, bytes, options } = signatureKey(input, 'public')
  // 验证 Node.js/OpenSSL 生成的标准 ECDSA 签名。签名端仍使用库的默认规范化输出。
  return curve.verify(keyBytes(signature, encoding), this.state.digest(), bytes, { ...options, lowS: false })
}

export function keyMethods(randomBytes) {
  // 两种写入器共用流操作，分别直接继承当前会话的 Writable。
  for (const [name, Type] of Object.entries({ Sign, Verify })) {
    Object.defineProperty(Type, 'name', { value: name })
    Object.setPrototypeOf(Type, Stream.Writable)
    Object.setPrototypeOf(Type.prototype, Stream.Writable.prototype)
    for (const [key, method] of Object.entries(Type.prototype)) {
      Object.defineProperty(method, 'name', { value: key })
    }
  }
  class EllipticExchange {
    #curve
    #private
    #public
    constructor(name) {
      this.#curve = curveFor(name)
    }
    generateKeys(encoding, format) {
      const pair = this.#curve.keygen(randomBytes(this.#curve.lengths.seed))
      this.#private = pair.secretKey
      this.#public = pair.publicKey
      return this.getPublicKey(encoding, format)
    }
    setPrivateKey(data, encoding) {
      const secret = Buffer.from(keyBytes(data, encoding))
      const pub = this.#curve.getPublicKey(secret)
      this.#private = secret
      this.#public = pub
      return this
    }
    setPublicKey(data, encoding) {
      const point = this.#curve.Point.fromBytes(keyBytes(data, encoding))
      this.#public = point.toBytes()
      return this
    }
    getPrivateKey(encoding) {
      if (!this.#private) throw new Error('Missing private key')
      return output(this.#private, encoding)
    }
    getPublicKey(encoding, format) {
      if (!this.#public) throw new Error('Missing public key')
      if (format === undefined) format = 'uncompressed'
      if (!['compressed', 'uncompressed'].includes(format)) throw new TypeError('Invalid point format')
      return output(this.#curve.Point.fromBytes(this.#public).toBytes(format === 'compressed'), encoding)
    }
    computeSecret(peer, inputEncoding, outputEncoding) {
      if (!this.#private) throw new Error('Missing private key')
      const point = this.#curve.getSharedSecret(this.#private, keyBytes(peer, inputEncoding), true)
      return output(point.subarray(1), outputEncoding)
    }
    static convertKey(key, name, inputEncoding, outputEncoding, format) {
      return new ECDH(name).setPublicKey(key, inputEncoding).getPublicKey(outputEncoding, format)
    }
  }

  function ECDH(name) {
    return Reflect.construct(EllipticExchange, [name], new.target ?? ECDH)
  }
  constructorNames({ ECDH })
  for (const key of ['computeSecret', 'setPrivateKey', 'setPublicKey', 'getPrivateKey', 'generateKeys', 'getPublicKey']) {
    ECDH.prototype[key] = EllipticExchange.prototype[key]
  }
  ECDH.convertKey = EllipticExchange.convertKey

  function generateKeySync(type, options) {
    const bits = options?.length
    const valid = type === 'aes' ? [128, 192, 256].includes(bits) : type === 'hmac' && Number.isInteger(bits) && bits >= 8
    if (!valid) throw new TypeError('Invalid key type or length')
    return new KeyObject(token, 'secret', randomBytes(Math.floor(bits / 8)))
  }

  function generateKeyPairSync(type, options) {
    if (options === undefined) options = {}
    const namedCurve = type === 'ec' ? options.namedCurve : undefined
    const scheme = type === 'ec' ? curveFor(namedCurve) : pairs.get(type) ?? kems.get(type)
    if (!scheme) throw new TypeError('Unsupported key type: ' + type)
    const seed = randomBytes(scheme.lengths.seed ?? 32)
    const pair = kems.has(type)
      ? { publicKey: kemPublic(type, seed), secretKey: seed }
      : scheme.keygen(seed)
    const encoded = type === 'ec' ? scheme.getPublicKey(pair.secretKey, false) : pair.publicKey
    const publicKey = new KeyObject(token, 'public', encoded, type, namedCurve)
    const privateKey = new KeyObject(token, 'private', pair.secretKey, type, namedCurve)
    return {
      publicKey: options.publicKeyEncoding ? publicKey.export(options.publicKeyEncoding) : publicKey,
      privateKey: options.privateKeyEncoding ? privateKey.export(options.privateKeyEncoding) : privateKey,
    }
  }

  function getKey(input, type) {
    if (!(input instanceof KeyObject)) return importKey(input, type)
    if (input.type === type) return input
    if (type === 'public' && input.type === 'private') return importKey(input, type)
    throw Object.assign(new TypeError('Wrong key type'), { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' })
  }

  return {
    ...kemMethods(randomBytes, getKey, keyBytes),
    ...rsaMethods(randomBytes, makeKey, getKey),
    KeyObject, ECDH, Sign, Verify, generateKeySync, generateKeyPairSync,
    createSign: (name, options) => new Sign(name, options),
    createVerify: (name, options) => new Verify(name, options),
    createECDH: name => new ECDH(name),
    getCurves: () => [...curves.keys()],
    createSecretKey: (data, encoding) => new KeyObject(token, 'secret', keyBytes(data, encoding)),
    createPublicKey: key => importKey(key, 'public'),
    createPrivateKey: key => importKey(key, 'private'),
    generateKey(type, options, callback) {
      Promise.resolve().then(() => generateKeySync(type, options)).then(key => callback(null, key), callback)
    },
    generateKeyPair(type, options, callback) {
      if (typeof options === 'function') {
        callback = options
        options = {}
      }
      Promise.resolve().then(() => generateKeyPairSync(type, options)).then(
        pair => callback(null, pair.publicKey, pair.privateKey), callback)
    },
    diffieHellman({ privateKey, publicKey }, callback) {
      const derive = () => {
        if (privateKey?.type === 'private' && publicKey?.type === 'public' && privateKey.asymmetricKeyType === 'ec' &&
            privateKey.asymmetricKeyDetails.namedCurve === publicKey.asymmetricKeyDetails?.namedCurve) {
          const scheme = curveFor(privateKey.asymmetricKeyDetails.namedCurve)
          return Buffer.from(scheme.getSharedSecret(keyBytes(privateKey), keyBytes(publicKey), true).subarray(1))
        }
        const type = privateKey?.asymmetricKeyType
        if (privateKey?.type !== 'private' || publicKey?.type !== 'public' ||
            !['x25519', 'x448'].includes(type) || publicKey.asymmetricKeyType !== type) {
          throw new TypeError('Expected matching private and public keys')
        }
        return Buffer.from(pairs.get(type).getSharedSecret(keyBytes(privateKey), keyBytes(publicKey)))
      }
      if (!callback) return derive()
      Promise.resolve().then(derive).then(value => callback(null, value), callback)
    },
  }
}
