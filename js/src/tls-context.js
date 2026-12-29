import { X509Certificate } from './certificates'
import { sessionBuiltin } from './bindings'
import { importKey, KeyObject } from './keys'
import { invalidArgumentType } from './platform-operations'
import { sha256 } from '@noble/hashes/sha2.js'

const versions = ['TLSv1.2', 'TLSv1.3']
const groups = new Map([
  ['p-256', 23], ['prime256v1', 23], ['secp256r1', 23],
  ['p-384', 24], ['secp384r1', 24], ['p-521', 25], ['secp521r1', 25],
  ['x25519', 29], ['x448', 30], ['secp256r1mlkem768', 4587], ['x25519mlkem768', 4588], ['secp384r1mlkem1024', 4589],
])
const contexts = new WeakMap()
const identities = new WeakMap()
const empty = Object.freeze([])
const bundled = Object.freeze(NODE_TLS_ROOTS)
let selectedRoots
let defaults
let api

function failure(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

// 48 字节只选择本会话内的系统服务端上下文。Android 自行生成、保管和轮换真实票据密钥。
export class TicketKeys {
  #bytes
  #selector
  explicit = false
  constructor(initial) {
    if (initial != null) this.set(initial, true)
  }
  #current() {
    this.#bytes ??= Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(48)))
    return this.#bytes
  }
  get() {
    return Buffer.from(this.#current())
  }
  set(value, option = false) {
    if (!ArrayBuffer.isView(value)) {
      invalidArgumentType(option ? 'options.ticketKeys' : 'buffer', 'an instance of Buffer, TypedArray, or DataView', value)
    }
    if (value.byteLength !== 48) {
      if (option) failure('ERR_INVALID_ARG_VALUE', "The property 'options.ticketKeys' must be exactly 48 bytes. Received " + value.byteLength)
      throw Object.assign(new Error('Session ticket keys must be a 48-byte buffer'), { code: 'ERR_INTERNAL_ASSERTION' })
    }
    this.#bytes = Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    this.#selector = undefined
    this.explicit = true
  }
  selector() {
    return this.#selector ??= Buffer.from(sha256(this.#current())).toString('base64')
  }
}

export function convertALPNProtocols(protocols, target) {
  if (Array.isArray(protocols)) {
    target.ALPNProtocols = Buffer.concat(protocols.map(protocol => {
      if (typeof protocol !== 'string') failure('ERR_INVALID_ARG_TYPE', 'Expected an ALPN protocol name')
      const data = Buffer.from(protocol)
      if (!data.length) failure('ERR_INVALID_ARG_VALUE', 'Empty ALPN protocol')
      if (data.length > 255) {
        throw Object.assign(new RangeError('ALPN protocol too long'), { code: 'ERR_OUT_OF_RANGE' })
      }
      return Buffer.concat([Buffer.of(data.length), data])
    }))
  } else if (ArrayBuffer.isView(protocols)) {
    const data = Buffer.from(new Uint8Array(protocols.buffer, protocols.byteOffset, protocols.byteLength))
    for (let offset = 0; offset < data.length;) {
      const size = data[offset++]
      if (!size || offset + size > data.length) failure('ERR_INVALID_ARG_VALUE', 'Invalid ALPN length')
      offset += size
    }
    target.ALPNProtocols = data
  }
}

function applicationProtocols(protocols) {
  const target = {}
  convertALPNProtocols(protocols, target)
  const data = target.ALPNProtocols
  if (!data || data.length > 65535) failure('ERR_INVALID_ARG_VALUE', 'Invalid ALPN list')
  const names = []
  for (let offset = 0; offset < data.length;) {
    const length = data[offset++]
    const name = data.toString('latin1', offset, offset + length)
    if (/[^\x01-\x7f]/.test(name)) failure('ERR_INVALID_ARG_VALUE', 'Android TLS requires ASCII protocol names')
    names.push(name)
    offset += length
  }
  return names
}

function parseCertificates(values) {
  if (!Array.isArray(values)) failure('ERR_INVALID_ARG_TYPE', 'Expected a certificate array')
  const list = []
  for (const value of values) {
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) failure('ERR_INVALID_ARG_TYPE', 'Expected a PEM certificate')
    const parts = value.toString().match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)
    if (!parts?.length) failure('ERR_CRYPTO_OPERATION_FAILED', 'Invalid certificate')
    try {
      for (const pem of parts) list.push(new X509Certificate(pem).toString())
    } catch {
      failure('ERR_CRYPTO_OPERATION_FAILED', 'Invalid certificate')
    }
  }
  return Object.freeze([...new Set(list)])
}

function names(cipher) {
  const standard = cipher.toUpperCase()
  if (!standard.includes('_WITH_')) return [standard]
  return [standard, standard.replace(/^TLS_/, '').replace('_WITH_', '-').replace(/AES_(\d+)/, 'AES$1').replaceAll('_', '-')]
}

function identity(options) {
  if (options.pfx == null && options.key == null && options.cert == null) return
  let key
  let chain
  if (options.pfx != null) {
    const data = sessionBuiltin('node:crypto').parsePKCS12(options.pfx, { passphrase: options.passphrase })
    key = data.privateKey
    chain = [data.certificate, ...data.additionalCertificates]
  } else {
    if (options.key != null) {
      const input = options.key
      try {
        key = input instanceof KeyObject ? input : importKey({
          key: input.pem ?? input, passphrase: input.passphrase ?? options.passphrase,
        }, 'private')
      } catch {
        failure('ERR_OSSL_UNSUPPORTED', 'Invalid TLS private key')
      }
    }
    if (options.cert != null) {
      try {
        const certificates = Array.isArray(options.cert) ? options.cert : [options.cert]
        chain = parseCertificates(certificates).map(pem => new X509Certificate(pem))
      } catch {
        failure('ERR_OSSL_PEM_NO_START_LINE', 'Invalid TLS certificate')
      }
    }
  }
  if (!chain?.[0] || key?.type !== 'private') failure('ERR_INVALID_ARG_VALUE', 'Expected TLS key and certificate together')
  if (!chain[0].checkPrivateKey(key)) failure('ERR_OSSL_X509_KEY_VALUES_MISMATCH', 'Certificate does not match key')
  const der = key.export({ format: 'der', type: 'pkcs8' })
  try {
    return { key: der.toString('base64'), chain: chain.map(value => value.raw.toString('base64')) }
  } finally {
    der.fill(0)
  }
}

function select(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) failure('ERR_INVALID_ARG_TYPE', 'Expected TLS options')
  if (options.rejectUnauthorized === false) {
    failure('ERR_INVALID_ARG_VALUE', 'Host trust verification is required')
  }
  const curve = options.ecdhCurve ?? api.DEFAULT_ECDH_CURVE
  if (typeof curve !== 'string') failure('ERR_INVALID_ARG_TYPE', 'Expected a curve name')
  const min = options.minVersion ?? api.DEFAULT_MIN_VERSION
  const max = options.maxVersion ?? api.DEFAULT_MAX_VERSION
  if (!versions.includes(min) || !versions.includes(max)) {
    failure('ERR_TLS_INVALID_PROTOCOL_VERSION', 'Expected TLSv1.2 or TLSv1.3')
  }
  const policy = { min, max }
  if (curve && curve !== 'auto') {
    const selected = curve.toLowerCase().split(':').map(name => groups.get(name))
    if (selected.includes(undefined)) failure('ERR_CRYPTO_OPERATION_FAILED', 'Unsupported named group')
    policy.groups = [...new Set(selected)]
  }
  const keys = identity(options)
  if (keys) policy.identity = keys
  if (options.secureOptions != null) policy.tickets = !(options.secureOptions & NODE_CRYPTO_CONSTANTS.SSL_OP_NO_TICKET)
  const selection = options.ciphers ?? api.DEFAULT_CIPHERS
  if (selection && selection !== 'DEFAULT' && selection !== defaults.join(':')) {
    if (typeof selection !== 'string') failure('ERR_INVALID_ARG_TYPE', 'Expected a cipher list')
    const wanted = new Set(selection.toUpperCase().split(':'))
    policy.ciphers = defaults.filter(cipher => names(cipher).some(name => wanted.has(name)))
    if (!policy.ciphers.length) failure('ERR_SSL_NO_CIPHER_MATCH', 'No enabled cipher matched')
  }
  if (options.ca != null) policy.ca = parseCertificates(Array.isArray(options.ca) ? options.ca : [options.ca])
  else if (selectedRoots) policy.ca = selectedRoots
  return Object.freeze(policy)
}

function SecureContext(protocol, flags, minVersion, maxVersion) {
  if (!new.target) return new SecureContext(protocol, flags, minVersion, maxVersion)
  if (protocol || flags) failure('ERR_INVALID_ARG_VALUE', 'OpenSSL protocol options are unavailable')
  initialize(this, { minVersion, maxVersion })
}

function initialize(object, options) {
  const policy = select(options)
  const tickets = new TicketKeys(options.ticketKeys)
  contexts.set(object, policy)
  object.context = Object.freeze({
    getMinProto: () => 0x0303 + versions.indexOf(policy.min),
    getMaxProto: () => 0x0303 + versions.indexOf(policy.max),
    getTicketKeys: () => tickets.get(),
    setTicketKeys: keys => tickets.set(keys),
  })
  return object
}

export function tlsPolicy(options = {}) {
  const policy = options.secureContext ? contexts.get(options.secureContext) : select(options)
  if (!policy) failure('ERR_INVALID_ARG_TYPE', 'Expected a SecureContext')
  const settings = { ...policy }
  if (options.ALPNProtocols != null) settings.alpn = applicationProtocols(options.ALPNProtocols)
  if (options.enableTrace) settings.trace = true
  return settings
}

export function setIdentity(socket, context) {
  const identity = context == null ? undefined : (contexts.get(context) ?? select(context)).identity
  // 尚未调用 connect 的 TLSSocket 已处于 opening，仍能为首次连接选择客户端身份。
  if ((socket.connecting && socket.pendingConnection) || socket.peer?.tls) return
  if (identity) identities.set(socket, identity)
  else identities.delete(socket)
}

export function applyIdentity(socket, policy) {
  if (identities.has(socket)) policy.identity = identities.get(socket)
  identities.delete(socket)
}

export function serverPolicy(options) {
  if (!options || typeof options !== 'object') failure('ERR_INVALID_ARG_TYPE', 'Expected TLS options')
  const { min, max, ciphers, groups, alpn, tickets, trace, identity, ca } = contexts.get(options) ?? tlsPolicy(options)
  return {
    min, max, ciphers, groups, alpn, tickets, trace, identity, ca,
    limit: api.CLIENT_RENEG_LIMIT, window: api.CLIENT_RENEG_WINDOW,
  }
}

function createSecureContext(options) {
  return initialize(Object.create(SecureContext.prototype), options || {})
}

export function tlsContext(system) {
  const roots = Object.freeze(system.tlsSystemRoots ?? [])
  const trusted = Object.freeze(system.tlsTrustedRoots ?? (system.tlsCustomContext ? empty : roots))
  defaults = system.tlsDefaultCiphers ?? system.tlsCiphers ?? []
  api = {
    SecureContext,
    createSecureContext,
    CLIENT_RENEG_LIMIT: 3,
    CLIENT_RENEG_WINDOW: 600,
    DEFAULT_ECDH_CURVE: 'auto',
    DEFAULT_MIN_VERSION: 'TLSv1.2',
    DEFAULT_MAX_VERSION: system.tlsProtocols?.includes('TLSv1.3') || !system.tlsProtocols ? 'TLSv1.3' : 'TLSv1.2',
    DEFAULT_CIPHERS: defaults.join(':'),
    getCiphers: () => (system.tlsCiphers ?? []).map(cipher => cipher.toLowerCase()).sort(),
    getCertificateCompressionAlgorithms: () => [],
    getCACertificates(type = 'default') {
      if (type === 'bundled') return bundled
      if (type === 'system') return roots
      if (type === 'extra') return empty
      if (type === 'default') return selectedRoots ?? trusted
      failure('ERR_INVALID_ARG_VALUE', 'Unknown certificate store')
    },
    setDefaultCACertificates(values) {
      selectedRoots = parseCertificates(values)
    },
  }
  Object.defineProperty(api, 'rootCertificates', { get: () => bundled, enumerable: true })
  return api
}
