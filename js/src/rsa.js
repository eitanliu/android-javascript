import { X509Certificate } from './certificates'
import { library, setEntropy } from './forge'

const keys = new WeakMap()
const jwkFields = { n: 'n', e: 'e', d: 'd', p: 'p', q: 'q', dp: 'dP', dq: 'dQ', qi: 'qInv' }

// RSA-SVE 交付与模数等宽的共享值，后续密钥派生由调用方所用协议决定。
export function rsaKem(input, ciphertext) {
  const key = keys.get(input)
  const forge = library()
  const size = Math.ceil(key.n.bitLength() / 8)
  if (ciphertext && ciphertext.length !== size) invalid('ERR_CRYPTO_OPERATION_FAILED')
  const prng = {
    getBytesSync(count) {
      for (;;) {
        const value = forge.random.getBytesSync(count)
        const number = new forge.jsbn.BigInteger(forge.util.bytesToHex(value), 16)
        if (number.compareTo(key.n) < 0) return value
      }
    },
  }
  const scheme = forge.kem.rsa.create({ generate: secret => secret }, { prng })
  try {
    if (ciphertext) {
      const secret = scheme.decrypt(key, Buffer.from(ciphertext).toString('latin1'), size)
      return Buffer.from(secret, 'latin1')
    }
    const sealed = scheme.encrypt(key, size)
    return { sharedKey: Buffer.from(sealed.key, 'latin1'), ciphertext: Buffer.from(sealed.encapsulation, 'latin1') }
  } catch (error) {
    if (error.code === 'ERR_SYNC_CALL_UNSUPPORTED') throw error
    invalid('ERR_CRYPTO_OPERATION_FAILED')
  }
}

export function rsaSignature(algorithm, data, input, signature) {
  const key = keys.get(input?.key ?? input)
  const digest = String(algorithm).toLowerCase().replace(/^rsa-/, '').replace('-', '')
  if (!key || !['sha1', 'sha256', 'sha384', 'sha512'].includes(digest)) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
  if (input.padding != null && input.padding !== NODE_CRYPTO_CONSTANTS.RSA_PKCS1_PADDING) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
  const state = library().md[digest].create().update(bytes(data).toString('latin1'))
  if (signature === undefined) {
    if (!key.d) invalid('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE')
    return Buffer.from(key.sign(state), 'latin1')
  }
  const publicKey = key.d ? library().pki.setRsaPublicKey(key.n, key.e) : key
  const inputSignature = bytes(signature).toString('latin1')
  try {
    return publicKey.verify(state.digest().getBytes(), inputSignature)
  } catch {
    return false
  }
}

function invalid(code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError('Invalid key or certificate argument'), { code })
}

function bytes(data, encoding) {
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer || typeof data === 'string') return Buffer.from(data, encoding)
  invalid()
}

function asDer(asn1) {
  return Buffer.from(library().asn1.toDer(asn1).getBytes(), 'latin1')
}

function asKey(key, type, makeKey) {
  const { pki } = library()
  if (type === 'public' && key.d) key = pki.setRsaPublicKey(key.n, key.e)
  if (type === 'private' && !key.d) invalid('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE')
  const encoded = type === 'private' ? pki.privateKeyToAsn1(key) : pki.publicKeyToAsn1(key)
  const object = makeKey(type, asDer(encoded), 'rsa', {
    modulusLength: key.n.bitLength(), publicExponent: BigInt(key.e.toString(10)),
  })
  keys.set(object, key)
  return object
}

function fromJwk(jwk, type) {
  const { pki, jsbn } = library()
  function number(name) {
    if (typeof jwk[name] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(jwk[name])) invalid('ERR_CRYPTO_INVALID_JWK')
    return new jsbn.BigInteger(Buffer.from(jwk[name], 'base64url').toString('hex'), 16)
  }
  if (type === 'public') return pki.setRsaPublicKey(number('n'), number('e'))
  return pki.setRsaPrivateKey(...Object.keys(jwkFields).map(number))
}

export function importRsa(input, type, makeKey) {
  if (keys.has(input)) return asKey(keys.get(input), type, makeKey)
  const { pki, asn1 } = library()
  const { key = input, format = 'pem', passphrase } = input
  if (format === 'jwk') return asKey(fromJwk(key, type), type, makeKey)
  const data = bytes(key)
  let value
  if (format === 'pem') {
    const pem = data.toString('utf8')
    if (pem.includes('BEGIN CERTIFICATE')) value = pki.certificateFromPem(pem).publicKey
    else if (/BEGIN [A-Z ]*PRIVATE KEY/.test(pem)) {
      value = passphrase == null ? pki.privateKeyFromPem(pem) : pki.decryptRsaPrivateKey(pem, bytes(passphrase).toString())
    } else value = pki.publicKeyFromPem(pem)
  } else if (format === 'der') {
    const object = asn1.fromDer(data.toString('latin1'))
    const privateKey = type === 'private' || input.type === 'pkcs8' || (input.type === 'pkcs1' && object.value.length > 2)
    value = privateKey ? pki.privateKeyFromAsn1(object) : pki.publicKeyFromAsn1(object)
  } else invalid('ERR_INVALID_ARG_VALUE')
  if (!value) invalid('ERR_CRYPTO_OPERATION_FAILED')
  return asKey(value, type, makeKey)
}

export function exportRsa(object, { format, type, cipher, passphrase }) {
  const { pki } = library()
  const key = keys.get(object)
  if (cipher != null || passphrase != null) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
  if (format === 'jwk') {
    const jwk = { kty: 'RSA' }
    for (const [name, field] of Object.entries(jwkFields)) {
      if (!key[field]) continue
      const hex = key[field].toString(16)
      jwk[name] = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex').toString('base64url')
    }
    return jwk
  }
  let value
  let label
  if (object.type === 'private') {
    if (!['pkcs1', 'pkcs8'].includes(type)) invalid('ERR_INVALID_ARG_VALUE')
    value = pki.privateKeyToAsn1(key)
    if (type === 'pkcs8') value = pki.wrapRsaPrivateKey(value)
    label = type === 'pkcs8' ? 'PRIVATE KEY' : 'RSA PRIVATE KEY'
  } else {
    if (!['pkcs1', 'spki'].includes(type)) invalid('ERR_INVALID_ARG_VALUE')
    value = type === 'spki' ? pki.publicKeyToAsn1(key) : pki.publicKeyToRSAPublicKey(key)
    label = type === 'spki' ? 'PUBLIC KEY' : 'RSA PUBLIC KEY'
  }
  const data = asDer(value)
  if (format === 'der') return data
  if (format !== 'pem') invalid('ERR_INVALID_ARG_VALUE')
  const lines = data.toString('base64').match(/.{1,64}/g).join('\n')
  return '-----BEGIN ' + label + '-----\n' + lines + '\n-----END ' + label + '-----\n'
}

function oaep(options) {
  const name = (options.oaepHash ?? 'sha1').toLowerCase().replace('-', '')
  if (!['sha1', 'sha256', 'sha384', 'sha512'].includes(name)) invalid('ERR_OSSL_EVP_INVALID_DIGEST')
  const label = options.oaepLabel == null ? '' : bytes(options.oaepLabel, options.encoding).toString('latin1')
  return { md: library().md[name].create(), label }
}

function spkac(input, encoding) {
  const { asn1, pki } = library()
  const data = bytes(input, encoding).toString('ascii').trim()
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  try {
    const sequence = asn1.fromDer(Buffer.from(data, 'base64').toString('latin1'), { strict: true, decodeBitStrings: false })
    const [request, algorithm, signature] = sequence.value
    if (sequence.value.length !== 3 || request.value.length !== 2 || signature.type !== asn1.Type.BITSTRING) return
    const [key, challenge] = request.value
    if (challenge.type !== asn1.Type.IA5STRING || signature.value.charCodeAt(0) !== 0) return
    return {
      publicKey: pki.publicKeyFromAsn1(asn1.fromDer(asn1.toDer(key))),
      challenge: Buffer.from(challenge.value, 'latin1'),
      data: asn1.toDer(request).getBytes(),
      algorithm: pki.oids[asn1.derToOid(algorithm.value[0].value)],
      signature: signature.value.slice(1),
    }
  } catch {
    return undefined
  }
}

function Certificate() {
  if (!new.target) return new Certificate()
}

Object.assign(Certificate, {
  exportChallenge(input, encoding) {
    return spkac(input, encoding)?.challenge ?? ''
  },
  exportPublicKey(input, encoding) {
    const request = spkac(input, encoding)
    if (!request) return ''
    return Buffer.from(library().pki.publicKeyToPem(request.publicKey, 64).replaceAll('\r\n', '\n'))
  },
  verifySpkac(input, encoding) {
    const request = spkac(input, encoding)
    const hash = /^(sha1|sha256|sha384|sha512)WithRSAEncryption$/i.exec(request?.algorithm)?.[1].toLowerCase()
    if (!hash) return false
    try {
      const digest = library().md[hash].create().update(request.data).digest().getBytes()
      return request.publicKey.verify(digest, request.signature)
    } catch {
      return false
    }
  },
})
Object.assign(Certificate.prototype, Certificate)

function parseBundle(bundle, options, makeKey, getKey) {
  if (!ArrayBuffer.isView(bundle) && !(bundle instanceof ArrayBuffer)) invalid()
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid()
  const passphrase = options.passphrase === undefined ? '' : bytes(options.passphrase).toString()
  if (passphrase.includes('\0')) invalid('ERR_INVALID_ARG_VALUE')
  const { asn1, pki, pkcs12 } = library()
  try {
    const pfx = pkcs12.pkcs12FromAsn1(asn1.fromDer(bytes(bundle).toString('latin1')), true, passphrase)
    const bags = pfx.safeContents.flatMap(content => content.safeBags)
    const secret = bags.find(bag => [pki.oids.keyBag, pki.oids.pkcs8ShroudedKeyBag].includes(bag.type))
    let privateKey = null
    if (secret?.key) privateKey = asKey(secret.key, 'private', makeKey)
    else if (secret?.asn1) privateKey = getKey({ key: asDer(secret.asn1), format: 'der', type: 'pkcs8' }, 'private')
    else if (secret) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
    let certificate = null
    const additionalCertificates = []
    for (const bag of bags) {
      if (bag.type !== pki.oids.certBag) continue
      const cert = new X509Certificate(asDer(bag.asn1 ?? pki.certificateToAsn1(bag.cert)))
      if (!certificate && privateKey && cert.checkPrivateKey(privateKey)) certificate = cert
      else additionalCertificates.push(cert)
    }
    return { privateKey, certificate, additionalCertificates }
  } catch (error) {
    if (error.code === 'ERR_CRYPTO_UNSUPPORTED_OPERATION') throw error
    if (/MAC could not be verified/.test(error.message)) invalid('ERR_OSSL_PKCS12_MAC_VERIFY_FAILURE')
    invalid('ERR_CRYPTO_OPERATION_FAILED')
  }
}

export function rsaMethods(randomBytes, makeKey, getKey) {
  setEntropy(randomBytes)
  function transform(method, keyType, padding) {
    return (options, data) => {
      const input = options?.key && keys.has(options.key) ? options.key : options
      const key = keys.get(getKey(input, keyType))
      if (!key) invalid('ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE')
      if (options.padding != null && options.padding !== padding) invalid('ERR_CRYPTO_UNSUPPORTED_OPERATION')
      const text = bytes(data, options.encoding).toString('latin1')
      try {
        return Buffer.from(method(key, text, options), 'latin1')
      } catch (error) {
        if (error.code) throw error
        invalid('ERR_CRYPTO_OPERATION_FAILED')
      }
    }
  }
  const { RSA_PKCS1_PADDING, RSA_PKCS1_OAEP_PADDING } = NODE_CRYPTO_CONSTANTS
  return {
    Certificate,
    parsePKCS12: (bundle, options = {}) => parseBundle(bundle, options, makeKey, getKey),
    publicEncrypt: transform((key, text, options) => key.encrypt(text, 'RSA-OAEP', oaep(options)), 'public', RSA_PKCS1_OAEP_PADDING),
    privateDecrypt: transform((key, text, options) => key.decrypt(text, 'RSA-OAEP', oaep(options)), 'private', RSA_PKCS1_OAEP_PADDING),
    privateEncrypt: transform((key, text) => key.sign(text, 'NONE'), 'private', RSA_PKCS1_PADDING),
    publicDecrypt: transform((key, text) => library().pki.rsa.decrypt(text, key, true), 'public', RSA_PKCS1_PADDING),
  }
}
