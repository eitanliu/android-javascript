import 'reflect-metadata'
import { X509Certificate as Certificate, BasicConstraintsExtension, SubjectAlternativeNameExtension } from '@peculiar/x509'
import { sha1 } from '@noble/hashes/legacy.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import ipaddr from 'ipaddr.js'
import { isIP } from './addresses'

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
  constructor(input) {
    const data = typeof input === 'string' ? input : ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input)
    this.#certificate = new Certificate(data)
    this.#alternatives = this.#certificate.getExtension(SubjectAlternativeNameExtension)?.names.items ?? []
  }
  get raw() {
    return Buffer.from(new Uint8Array(this.#certificate.rawData))
  }
  get subject() {
    return this.#certificate.subject.replace(/, (?=[A-Za-z0-9.]+=)/g, '\n')
  }
  get issuer() {
    return this.#certificate.issuer.replace(/, (?=[A-Za-z0-9.]+=)/g, '\n')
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
  checkHost(host, options = {}) {
    const dns = this.#alternatives.filter(item => item.type === 'dns').map(item => item.value)
    if (options.subject === 'always' || (!dns.length && options.subject !== 'never')) {
      dns.push(...this.#certificate.subjectName.getField('CN'))
    }
    return dns.find(value => dnsMatch(host, value, options.wildcards !== false))
  }
  checkIP(ip) {
    if (!isIP(ip)) throw new TypeError('Invalid IP address')
    return this.#alternatives.some(item => item.type === 'ip' && ipMatch(ip, item.value)) ? ip : undefined
  }
  checkEmail(email) {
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
