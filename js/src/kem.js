import { ml_kem512, ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { compare } from '@stablelib/constant-time'

export const kems = new Map([
  ['ml-kem-512', ml_kem512], ['ml-kem-768', ml_kem768], ['ml-kem-1024', ml_kem1024],
])

function invalid(code = 'ERR_INVALID_ARG_VALUE') {
  throw Object.assign(new TypeError('Invalid key encapsulation argument'), { code })
}

function withPair(scheme, seed, use) {
  const pair = scheme.keygen(seed)
  try {
    return use(pair)
  } finally {
    pair.secretKey.fill(0)
  }
}

export function kemPublic(type, seed) {
  return withPair(kems.get(type), seed, pair => Buffer.from(pair.publicKey))
}

export function exportKem(key, bytes, format) {
  const privateKey = key.type === 'private'
  if (format === (privateKey ? 'raw-seed' : 'raw-public')) return Buffer.from(bytes)
  if (format !== 'jwk') invalid()
  const publicKey = privateKey ? kemPublic(key.asymmetricKeyType, bytes) : bytes
  const jwk = { kty: 'AKP', alg: key.asymmetricKeyType.toUpperCase(), pub: publicKey.toString('base64url') }
  if (privateKey) jwk.priv = bytes.toString('base64url')
  return jwk
}

export function importKem({ key, format, asymmetricKeyType }, type, makeKey) {
  const jwk = format === 'jwk'
  const algorithm = jwk ? key.alg?.toLowerCase() : asymmetricKeyType
  const scheme = kems.get(algorithm)
  if (!scheme) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
  const privateKey = jwk ? key.priv !== undefined : format === 'raw-seed'
  const bytes = jwk ? Buffer.from(privateKey ? key.priv : key.pub, 'base64url') : Buffer.from(key)
  if (bytes.length !== (privateKey ? scheme.lengths.seed : scheme.lengths.publicKey)) invalid()
  if (privateKey) {
    const publicKey = kemPublic(algorithm, bytes)
    if (jwk && key.pub && compare(publicKey, Buffer.from(key.pub, 'base64url')) !== 1) invalid()
    if (type === 'public') return makeKey(type, publicKey, algorithm)
  } else if (type !== 'public') invalid('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE')
  return makeKey(type, bytes, algorithm)
}

function result(callback, fn) {
  if (callback === undefined) return fn()
  if (typeof callback !== 'function') invalid('ERR_INVALID_ARG_TYPE')
  Promise.resolve().then(fn).then(value => callback(null, value), callback)
}

export function kemMethods(randomBytes, getKey, keyBytes) {
  return {
    encapsulate(input, callback) {
      const key = getKey(input, 'public')
      const scheme = kems.get(key.asymmetricKeyType)
      if (!scheme) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
      return result(callback, () => {
        const { sharedSecret, cipherText } = scheme.encapsulate(keyBytes(key), randomBytes(scheme.lengths.msgRand))
        return { sharedKey: Buffer.from(sharedSecret), ciphertext: Buffer.from(cipherText) }
      })
    },
    decapsulate(input, ciphertext, callback) {
      const key = getKey(input, 'private')
      const scheme = kems.get(key.asymmetricKeyType)
      if (!scheme) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
      if (!ArrayBuffer.isView(ciphertext) && !(ciphertext instanceof ArrayBuffer)) invalid('ERR_INVALID_ARG_TYPE')
      return result(callback, () => {
        if (ciphertext.byteLength !== scheme.lengths.cipherText) invalid('ERR_CRYPTO_OPERATION_FAILED')
        return withPair(scheme, keyBytes(key), pair => Buffer.from(scheme.decapsulate(keyBytes(ciphertext), pair.secretKey)))
      })
    },
  }
}
