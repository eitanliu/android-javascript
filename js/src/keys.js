import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { p256, p384, p521 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { compare } from '@stablelib/constant-time'

const curves = new Map([['prime256v1', p256], ['secp384r1', p384], ['secp521r1', p521], ['secp256k1', secp256k1]])
const pairs = new Map([['ed25519', ed25519], ['x25519', x25519]])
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
  return name === 'ed25519' ? 'Ed25519' : 'X25519'
}

function curveFor(name) {
  const curve = curves.get(name)
  if (!curve) throw Object.assign(new TypeError('Unsupported curve: ' + name), { code: 'ERR_CRYPTO_INVALID_CURVE' })
  return curve
}

const token = Symbol()
export class KeyObject {
  constructor(permission, type, bytes, algorithm) {
    if (permission !== token) throw new TypeError('Illegal constructor')
    material.set(this, Buffer.from(bytes))
    Object.defineProperties(this, {
      type: { value: type },
      asymmetricKeyType: { value: algorithm },
      symmetricKeySize: { value: type === 'secret' ? bytes.length : undefined },
    })
  }

  equals(other) {
    return this.type === other?.type && this.asymmetricKeyType === other.asymmetricKeyType &&
      !!material.has(other) && compare(keyBytes(this), keyBytes(other)) === 1
  }

  export(options = {}) {
    const raw = keyBytes(this)
    if (options.format === 'raw' || (this.type === 'secret' && options.format === undefined)) return Buffer.from(raw)
    if (options.format !== 'jwk') throw new Error('Only raw and JWK key formats are supported')
    if (this.type === 'secret') return { kty: 'oct', k: raw.toString('base64url') }
    const key = this.type === 'private' ? pairs.get(this.asymmetricKeyType).getPublicKey(raw) : raw
    const result = { kty: 'OKP', crv: encodedCurve(this.asymmetricKeyType), x: output(key, 'base64url') }
    if (this.type === 'private') result.d = raw.toString('base64url')
    return result
  }
}

function importKey(input, type) {
  if (input instanceof KeyObject && type === 'public' && input.type === 'private') {
    const publicBytes = pairs.get(input.asymmetricKeyType).getPublicKey(keyBytes(input))
    return new KeyObject(token, 'public', publicBytes, input.asymmetricKeyType)
  }
  const { key, format } = input
  if (format !== 'jwk' || key?.kty !== 'OKP' || !['Ed25519', 'X25519'].includes(key.crv)) {
    throw new TypeError('Expected an Ed25519 or X25519 JWK')
  }
  const algorithm = key.crv.toLowerCase()
  const value = Buffer.from(type === 'private' ? key.d : key.x, 'base64url')
  if (value.length !== 32) throw new RangeError('Invalid key length')
  if (type === 'private' && key.x && output(pairs.get(algorithm).getPublicKey(value), 'base64url') !== key.x) {
    throw new TypeError('Inconsistent key pair')
  }
  return new KeyObject(token, type, value, algorithm)
}

export function keyMethods(randomBytes) {
  class ECDH {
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
    getPublicKey(encoding, format = 'uncompressed') {
      if (!this.#public) throw new Error('Missing public key')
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

  function generateKeySync(type, options) {
    const bits = options?.length
    const valid = type === 'aes' ? [128, 192, 256].includes(bits) : type === 'hmac' && Number.isInteger(bits) && bits >= 8
    if (!valid) throw new TypeError('Invalid key type or length')
    return new KeyObject(token, 'secret', randomBytes(Math.floor(bits / 8)))
  }

  function generateKeyPairSync(type, options = {}) {
    const scheme = pairs.get(type)
    if (!scheme) throw new TypeError('Unsupported key type: ' + type)
    const pair = scheme.keygen(randomBytes(32))
    const publicKey = new KeyObject(token, 'public', pair.publicKey, type)
    const privateKey = new KeyObject(token, 'private', pair.secretKey, type)
    return {
      publicKey: options.publicKeyEncoding ? publicKey.export(options.publicKeyEncoding) : publicKey,
      privateKey: options.privateKeyEncoding ? privateKey.export(options.privateKeyEncoding) : privateKey,
    }
  }

  return {
    KeyObject, ECDH, generateKeySync, generateKeyPairSync,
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
        if (privateKey?.type !== 'private' || publicKey?.type !== 'public' ||
            privateKey.asymmetricKeyType !== 'x25519' || publicKey.asymmetricKeyType !== 'x25519') {
          throw new TypeError('Expected X25519 private and public keys')
        }
        return Buffer.from(x25519.getSharedSecret(keyBytes(privateKey), keyBytes(publicKey)))
      }
      if (!callback) return derive()
      Promise.resolve().then(derive).then(value => callback(null, value), callback)
    },
  }
}
