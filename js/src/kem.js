import { ml_kem512, ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { p256, p384, p521 } from '@noble/curves/nist.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { x448 } from '@noble/curves/ed448.js'
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { compare } from '@stablelib/constant-time'
import { rsaKem } from './rsa'

export const kems = new Map([
  ['ml-kem-512', ml_kem512], ['ml-kem-768', ml_kem768], ['ml-kem-1024', ml_kem1024],
])

// RFC 9180 表 2 的 KEM 编号、曲线和密钥派生函数。NIST 曲线的封装值为未压缩点。
const dhKems = new Map([
  ['prime256v1', { id: 0x10, curve: p256, hash: sha256, length: 65 }],
  ['secp384r1', { id: 0x11, curve: p384, hash: sha384, length: 97 }],
  ['secp521r1', { id: 0x12, curve: p521, hash: sha512, length: 133 }],
  ['x25519', { id: 0x20, curve: x25519, hash: sha256, length: 32 }],
  ['x448', { id: 0x21, curve: x448, hash: sha512, length: 56 }],
])

function curveKem(key, bytes, randomBytes, ciphertext) {
  const ec = key.asymmetricKeyType === 'ec'
  const suite = dhKems.get(ec ? key.asymmetricKeyDetails.namedCurve : key.asymmetricKeyType)
  if (!suite || (ciphertext && ciphertext.length !== suite.length)) invalid('ERR_CRYPTO_OPERATION_FAILED')
  const { id, curve, hash } = suite
  const version = Buffer.concat([Buffer.from('HPKE-v1KEM'), Buffer.of(0, id)])
  const seed = ciphertext ? null : randomBytes(curve.lengths.seed)
  let ephemeral
  let shared
  let input
  try {
    if (seed) ephemeral = curve.keygen(seed).secretKey
    const secret = ephemeral ?? bytes
    const publicKey = curve.getPublicKey(secret, false)
    const peer = ciphertext ?? bytes
    const encapsulated = ciphertext ?? publicKey
    const recipient = ciphertext ? publicKey : bytes
    shared = ec ? curve.getSharedSecret(secret, peer, true).subarray(1) : curve.getSharedSecret(secret, peer)
    input = Buffer.concat([version, Buffer.from('eae_prk'), shared])
    const info = Buffer.concat([Buffer.of(0, hash.outputLen), version, Buffer.from('shared_secret'), encapsulated, recipient])
    const sharedKey = Buffer.from(hkdf(hash, input, undefined, info, hash.outputLen))
    return ciphertext ? sharedKey : { sharedKey, ciphertext: Buffer.from(encapsulated) }
  } catch (error) {
    if (error.code === 'ERR_SYNC_CALL_UNSUPPORTED') throw error
    invalid('ERR_CRYPTO_OPERATION_FAILED')
  } finally {
    seed?.fill(0)
    ephemeral?.fill(0)
    shared?.fill(0)
    input?.fill(0)
  }
}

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
      return result(callback, () => {
        if (key.asymmetricKeyType === 'rsa') return rsaKem(key)
        if (!scheme) return curveKem(key, keyBytes(key), randomBytes)
        const { sharedSecret, cipherText } = scheme.encapsulate(keyBytes(key), randomBytes(scheme.lengths.msgRand))
        return { sharedKey: Buffer.from(sharedSecret), ciphertext: Buffer.from(cipherText) }
      })
    },
    decapsulate(input, ciphertext, callback) {
      const key = getKey(input, 'private')
      const scheme = kems.get(key.asymmetricKeyType)
      if (!ArrayBuffer.isView(ciphertext) && !(ciphertext instanceof ArrayBuffer)) invalid('ERR_INVALID_ARG_TYPE')
      return result(callback, () => {
        if (key.asymmetricKeyType === 'rsa') return rsaKem(key, keyBytes(ciphertext))
        if (!scheme) return curveKem(key, keyBytes(key), randomBytes, keyBytes(ciphertext))
        if (ciphertext.byteLength !== scheme.lengths.cipherText) invalid('ERR_CRYPTO_OPERATION_FAILED')
        return withPair(scheme, keyBytes(key), pair => Buffer.from(scheme.decapsulate(keyBytes(ciphertext), pair.secretKey)))
      })
    },
  }
}
