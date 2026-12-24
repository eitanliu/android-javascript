import { AsnParser, AsnSerializer, OctetString } from '@peculiar/asn1-schema'
import { AlgorithmIdentifier, SubjectPublicKeyInfo } from '@peculiar/asn1-x509'
import { ECParameters, ECPrivateKey, id_ecPublicKey, id_secp256r1, id_secp384r1, id_secp521r1 } from '@peculiar/asn1-ecc'
import { PrivateKey, PrivateKeyInfo } from '@peculiar/asn1-pkcs8'
import { library } from './forge'

const algorithms = {
  ec: id_ecPublicKey, ed25519: '1.3.101.112', x25519: '1.3.101.110', x448: '1.3.101.111',
  'ml-kem-512': '2.16.840.1.101.3.4.4.1', 'ml-kem-768': '2.16.840.1.101.3.4.4.2', 'ml-kem-1024': '2.16.840.1.101.3.4.4.3',
}
const curves = {
  prime256v1: id_secp256r1, secp384r1: id_secp384r1, secp521r1: id_secp521r1, secp256k1: '1.3.132.0.10',
}

function byOid(map, oid) {
  return Object.keys(map).find(key => map[key] === oid)
}

function invalid() {
  throw Object.assign(new TypeError('Unsupported key encoding'), { code: 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS' })
}

function encode(value) {
  return AsnSerializer.serialize(value)
}

function pem(data, label) {
  const lines = data.toString('base64').match(/.{1,64}/g)
  return ['-----BEGIN ' + label + '-----', ...lines, '-----END ' + label + '-----', ''].join('\n')
}

export function encodeKey(key, raw, options, publicBytes) {
  if (options.cipher != null || options.passphrase != null) invalid()
  const type = key.asymmetricKeyType
  const algorithm = new AlgorithmIdentifier({ algorithm: algorithms[type] })
  if (type === 'ec') {
    algorithm.parameters = encode(new ECParameters({ namedCurve: curves[key.asymmetricKeyDetails.namedCurve] }))
  }
  let label
  let der
  if (key.type === 'public') {
    if (options.type !== 'spki') invalid()
    label = 'PUBLIC KEY'
    der = encode(new SubjectPublicKeyInfo({ algorithm, subjectPublicKey: Uint8Array.from(raw).buffer }))
  } else {
    let data
    if (type === 'ec') {
      const ec = new ECPrivateKey({
        privateKey: new OctetString(Uint8Array.from(raw).buffer),
        publicKey: Uint8Array.from(publicBytes()).buffer,
      })
      if (options.type === 'sec1') {
        ec.parameters = AsnParser.parse(algorithm.parameters, ECParameters)
        label = 'EC PRIVATE KEY'
        der = encode(ec)
      } else data = encode(ec)
    } else if (type.startsWith('ml-kem-')) {
      const { asn1 } = library()
      const seed = asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, false, raw.toString('latin1'))
      data = Buffer.from(asn1.toDer(seed).getBytes(), 'latin1')
    } else data = encode(new OctetString(Uint8Array.from(raw).buffer))
    if (!der) {
      if (options.type !== 'pkcs8') invalid()
      label = 'PRIVATE KEY'
      der = encode(new PrivateKeyInfo({ privateKeyAlgorithm: algorithm, privateKey: new PrivateKey(data) }))
    }
  }
  const buffer = Buffer.from(der)
  return options.format === 'pem' ? pem(buffer, label) : buffer
}

export function decodeKey(input) {
  let { type, key = input, format = 'pem' } = input
  if (format === 'pem') {
    const text = Buffer.from(key).toString('utf8')
    const match = /-----BEGIN (PUBLIC KEY|PRIVATE KEY|EC PRIVATE KEY)-----([a-zA-Z0-9+/=\s]+)-----END \1-----/.exec(text)
    if (!match) return
    type = { 'PUBLIC KEY': 'spki', 'PRIVATE KEY': 'pkcs8', 'EC PRIVATE KEY': 'sec1' }[match[1]]
    key = Buffer.from(match[2], 'base64')
  }
  if (!['spki', 'pkcs8', 'sec1'].includes(type)) return
  const encoded = type === 'sec1' ? null : AsnParser.parse(key, type === 'spki' ? SubjectPublicKeyInfo : PrivateKeyInfo)
  const descriptor = type === 'spki' ? encoded.algorithm : encoded?.privateKeyAlgorithm
  const algorithm = type === 'sec1' ? 'ec' : byOid(algorithms, descriptor.algorithm)
  if (!algorithm) return
  const secret = type !== 'spki'
  let raw = type === 'sec1' ? key : secret ? encoded.privateKey.buffer : encoded.subjectPublicKey
  let namedCurve
  let publicKey
  if (algorithm === 'ec') {
    const privateKey = secret ? AsnParser.parse(raw, ECPrivateKey) : null
    const parameters = descriptor?.parameters ? AsnParser.parse(descriptor.parameters, ECParameters) : privateKey?.parameters
    namedCurve = byOid(curves, parameters?.namedCurve)
    if (!namedCurve) invalid()
    if (secret) {
      publicKey = privateKey.publicKey
      raw = privateKey.privateKey.buffer
    }
  } else if (secret && algorithm.startsWith('ml-kem-')) {
    const { asn1 } = library()
    const data = asn1.fromDer(Buffer.from(raw).toString('latin1'))
    if (data.tagClass !== asn1.Class.CONTEXT_SPECIFIC || data.type !== 0 || data.constructed) invalid()
    raw = Buffer.from(data.value, 'latin1')
  } else if (secret) {
    raw = AsnParser.parse(raw, OctetString).buffer
  }
  return { algorithm, namedCurve, secret, raw: Buffer.from(raw), publicKey }
}
