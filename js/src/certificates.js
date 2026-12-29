import 'reflect-metadata'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import {
  X509Certificate as Certificate, BasicConstraintsExtension, SubjectAlternativeNameExtension,
  AuthorityInfoAccessExtension, AuthorityKeyIdentifierExtension, SubjectKeyIdentifierExtension,
  KeyUsagesExtension, KeyUsageFlags, ExtendedKeyUsageExtension,
} from '@peculiar/x509'
import { AsnParser } from '@peculiar/asn1-schema'
import { Certificate as AsnCertificate, AuthorityInfoAccessSyntax } from '@peculiar/asn1-x509'
import { ed25519 } from '@noble/curves/ed25519.js'
import { importKey, keyBytes, KeyObject, Verify } from './keys'
import { rsaSignature } from './rsa'
import { sha1 } from '@noble/hashes/legacy.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import ipaddr from 'ipaddr.js'
import { isIP } from './addresses'

const algorithms = {
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption',
  '1.2.840.113549.1.1.10': 'rsassaPss',
  '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption',
  '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
  '1.2.840.10045.4.1': 'ecdsa-with-SHA1',
  '1.2.840.10045.4.3.2': 'ecdsa-with-SHA256',
  '1.2.840.10045.4.3.3': 'ecdsa-with-SHA384',
  '1.2.840.10045.4.3.4': 'ecdsa-with-SHA512',
  '1.3.101.112': 'ED25519',
}

function validateKey(key, type) {
  if (!(key instanceof KeyObject)) {
    throw Object.assign(new TypeError('Expected a KeyObject'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (key.type !== type) throw Object.assign(new TypeError('Expected a ' + type + ' key'), { code: 'ERR_INVALID_ARG_VALUE' })
}

function namesOf(name) {
  const out = Object.create(null)
  for (const field of name.toJSON()) {
    for (const [key, values] of Object.entries(field)) {
      const merged = [out[key] ?? [], values].flat()
      out[key] = merged.length === 1 ? merged[0] : merged
    }
  }
  return out
}

function fingerprint(bytes, digest) {
  return Buffer.from(digest(bytes)).toString('hex').toUpperCase().match(/../g).join(':')
}

function dateString(date) {
  const [, day, month, year, time] = date.toUTCString().split(' ')
  return month + ' ' + String(Number(day)).padStart(2) + ' ' + time + ' ' + year + ' GMT'
}

function dnsMatch(host, pattern, wildcards = true) {
  const clean = value => value.replace(/\.$/, '').toLowerCase()
  if (!host || !pattern || /[^a-zA-Z0-9._-]/.test(host) || /[^a-zA-Z0-9.*_-]/.test(pattern)) return false
  const actual = clean(host).split('.')
  const expected = clean(pattern).split('.')
  if (actual.length !== expected.length || actual.includes('') || expected.includes('')) return false
  return expected.every((piece, index) => {
    if (piece === '*' && wildcards) return index === 0 && expected.length >= 3
    return piece === actual[index]
  })
}

function ipMatch(host, value) {
  return !!isIP(host) && isIP(host) === isIP(value) && ipaddr.parse(host).toString() === ipaddr.parse(value).toString()
}

export class X509Certificate {
  #certificate
  #alternatives
  #algorithm
  #key
  #issuer
  static fromChain(chain) {
    let issuer
    for (let i = chain.length - 1; i >= 0; i--) {
      const cert = new X509Certificate(chain[i])
      if (issuer && cert.checkIssued(issuer)) cert.#issuer = issuer
      issuer = cert
    }
    return issuer
  }
  constructor(input) {
    if (typeof input !== 'string' && !ArrayBuffer.isView(input) && !(input instanceof ArrayBuffer)) {
      invalidArgumentType('buffer', 'of type string or an instance of Buffer, TypedArray, or DataView', input)
    }
    const data = typeof input === 'string' ? input : ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input)
    this.#certificate = new Certificate(data)
    this.#alternatives = this.#certificate.getExtension(SubjectAlternativeNameExtension)?.names.items ?? []
  }
  get raw() {
    return Buffer.from(new Uint8Array(this.#certificate.rawData))
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[X509Certificate]', 'special') ?? this
    const metadata = {}
    for (const name of [
      'subject', 'subjectAltName', 'issuer', 'infoAccess', 'validFrom', 'validTo', 'validFromDate', 'validToDate',
      'fingerprint', 'fingerprint256', 'fingerprint512', 'keyUsage', 'serialNumber', 'signatureAlgorithm', 'signatureAlgorithmOid',
    ]) {
      metadata[name] = this[name]
    }
    return 'X509Certificate ' + inspect(metadata, { ...options, depth: options.depth == null ? null : options.depth - 1 })
  }
  get subject() {
    return this.#certificate.subject.replace(/, (?=[A-Za-z0-9.]+=)/g, '\n')
  }
  get issuer() {
    return this.#certificate.issuer.replace(/, (?=[A-Za-z0-9.]+=)/g, '\n')
  }
  get issuerCertificate() {
    return this.#issuer
  }
  get signatureAlgorithmOid() {
    this.#algorithm ??= AsnParser.parse(this.#certificate.rawData, AsnCertificate).signatureAlgorithm.algorithm
    return this.#algorithm
  }
  get signatureAlgorithm() {
    return algorithms[this.signatureAlgorithmOid]
  }
  get infoAccess() {
    const extension = this.#certificate.getExtension(AuthorityInfoAccessExtension)
    if (!extension) return
    const methods = { '1.3.6.1.5.5.7.48.1': 'OCSP', '1.3.6.1.5.5.7.48.2': 'CA Issuers' }
    return AsnParser.parse(extension.value, AuthorityInfoAccessSyntax).flatMap(({ accessMethod, accessLocation }) => {
      const url = accessLocation.uniformResourceIdentifier
      if (!url) return []
      const value = /[,"\\\x00-\x1f]/.test(url) ? JSON.stringify(url) : url
      return [(methods[accessMethod] ?? accessMethod) + ' - URI:' + value]
    }).join('\n') || undefined
  }
  get keyUsage() {
    const usages = this.#certificate.getExtension(ExtendedKeyUsageExtension)?.usages
    return usages && Array.from(usages)
  }
  get publicKey() {
    this.#key ??= importKey({ key: this.#certificate.publicKey.rawData, type: 'spki', format: 'der' }, 'public')
    return this.#key
  }
  checkIssued(other) {
    if (!(other instanceof X509Certificate)) {
      throw Object.assign(new TypeError('Expected a certificate'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (this.issuer !== other.subject) return false
    const authority = this.#certificate.getExtension(AuthorityKeyIdentifierExtension)?.keyId
    const subject = other.#certificate.getExtension(SubjectKeyIdentifierExtension)?.keyId
    if (authority && subject && authority !== subject) return false
    const usage = other.#certificate.getExtension(KeyUsagesExtension)
    return !usage || !!(usage.usages & KeyUsageFlags.keyCertSign)
  }
  checkPrivateKey(key) {
    validateKey(key, 'private')
    return this.publicKey.equals(importKey(key, 'public'))
  }
  verify(key) {
    validateKey(key, 'public')
    const { tbs, signature, signatureAlgorithm } = this.#certificate
    const digest = signatureAlgorithm.hash?.name
    const input = Buffer.from(tbs)
    const bytes = Buffer.from(signature)
    if (signatureAlgorithm.name === 'RSASSA-PKCS1-v1_5' && key.asymmetricKeyType === 'rsa') {
      return rsaSignature(digest, input, key, bytes)
    }
    if (signatureAlgorithm.name === 'ECDSA' && key.asymmetricKeyType === 'ec') {
      return new Verify(digest).update(input).verify(key, bytes)
    }
    if (this.signatureAlgorithmOid === '1.3.101.112' && key.asymmetricKeyType === 'ed25519') {
      return ed25519.verify(bytes, input, keyBytes(key), { zip215: false })
    }
    return false
  }
  get serialNumber() {
    return this.#certificate.serialNumber.toUpperCase()
  }
  get validFromDate() {
    return new Date(this.#certificate.notBefore)
  }
  get validToDate() {
    return new Date(this.#certificate.notAfter)
  }
  get validFrom() {
    return dateString(this.validFromDate)
  }
  get validTo() {
    return dateString(this.validToDate)
  }
  get ca() {
    return this.#certificate.getExtension(BasicConstraintsExtension)?.ca ?? false
  }
  get fingerprint() {
    return fingerprint(this.raw, sha1)
  }
  get fingerprint256() {
    return fingerprint(this.raw, sha256)
  }
  get fingerprint512() {
    return fingerprint(this.raw, sha512)
  }
  get subjectAltName() {
    const types = { dns: 'DNS', email: 'email', ip: 'IP Address', url: 'URI' }
    return this.#alternatives.map(({ type, value }) => {
      const text = /[,"\\\x00-\x1f]/.test(value) ? JSON.stringify(value) : value
      return (types[type] ?? type) + ':' + text
    }).join(', ') || undefined
  }
  checkHost(host, options) {
    options ??= {}
    const dns = this.#alternatives.filter(item => item.type === 'dns').map(item => item.value)
    if (options.subject === 'always' || (!dns.length && options.subject !== 'never')) {
      dns.push(...this.#certificate.subjectName.getField('CN'))
    }
    return dns.find(value => dnsMatch(host, value, options.wildcards !== false))
  }
  checkIP(ip, options) {
    if (!isIP(ip)) throw new TypeError('Invalid IP address')
    return this.#alternatives.some(item => item.type === 'ip' && ipMatch(ip, item.value)) ? ip : undefined
  }
  checkEmail(email, options) {
    return this.#alternatives.some(item => item.type === 'email' && item.value === email) ? email : undefined
  }
  toString() {
    const lines = this.raw.toString('base64').match(/.{1,64}/g)
    return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join('\n')
  }
  toJSON() {
    return this.toString()
  }
  toLegacyObject() {
    return {
      raw: this.raw,
      subject: namesOf(this.#certificate.subjectName),
      issuer: namesOf(this.#certificate.issuerName),
      subjectaltname: this.subjectAltName,
      serialNumber: this.serialNumber,
      fingerprint: this.fingerprint,
      fingerprint256: this.fingerprint256,
      fingerprint512: this.fingerprint512,
      valid_from: this.validFrom,
      valid_to: this.validTo,
      ca: this.ca,
    }
  }
}

// 此方法只比较名称。真实握手始终由 Android 校验信任链和主机名。
export function checkServerIdentity(host, cert) {
  let matched = false
  if (cert.raw || cert instanceof X509Certificate) {
    const certificate = cert instanceof X509Certificate ? cert : new X509Certificate(cert.raw)
    matched = isIP(host) ? certificate.checkIP(host) : certificate.checkHost(host)
  } else {
    const alt = cert.subjectaltname ?? ''
    if (!/["\\\x00-\x1f]/.test(alt)) {
      const fields = alt.split(', ')
      if (isIP(host)) {
        matched = fields.some(item => item.startsWith('IP Address:') && ipMatch(host, item.slice(11)))
      } else {
        const dns = fields.filter(field => field.startsWith('DNS:')).map(field => field.slice(4))
        if (!dns.length && cert.subject?.CN) dns.push(...[cert.subject.CN].flat())
        matched = dns.some(value => dnsMatch(host, value))
      }
    }
  }
  if (matched) return undefined
  const reason = 'Hostname/IP does not match certificate names'
  return Object.assign(new Error(reason), { code: 'ERR_TLS_CERT_ALTNAME_INVALID', reason, host, cert })
}
