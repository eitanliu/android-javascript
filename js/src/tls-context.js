import { X509Certificate } from './certificates'

const versions = ['TLSv1.2', 'TLSv1.3']
const contexts = new WeakMap()
const empty = Object.freeze([])
const bundled = Object.freeze(NODE_TLS_ROOTS)
let selectedRoots
let defaults
let api

function failure(code, message) {
  throw Object.assign(new TypeError(message), { code })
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

function select(options) {
  if (options.key || options.cert || options.pfx || options.rejectUnauthorized === false) {
    failure('ERR_INVALID_ARG_VALUE', 'TLS identity and trust belong to the host')
  }
  if ((options.ecdhCurve ?? api.DEFAULT_ECDH_CURVE) !== 'auto') {
    failure('ERR_CRYPTO_OPERATION_FAILED', 'Android selects the supported curves')
  }
  const min = options.minVersion ?? api.DEFAULT_MIN_VERSION
  const max = options.maxVersion ?? api.DEFAULT_MAX_VERSION
  if (!versions.includes(min) || !versions.includes(max)) {
    failure('ERR_TLS_INVALID_PROTOCOL_VERSION', 'Expected TLSv1.2 or TLSv1.3')
  }
  const policy = { min, max }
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
  contexts.set(object, policy)
  object.context = Object.freeze({
    getMinProto: () => 0x0303 + versions.indexOf(policy.min),
    getMaxProto: () => 0x0303 + versions.indexOf(policy.max),
  })
  return object
}

export function tlsPolicy(options = {}) {
  const policy = options.secureContext ? contexts.get(options.secureContext) : select(options)
  if (!policy) failure('ERR_INVALID_ARG_TYPE', 'Expected a SecureContext')
  if (options.ALPNProtocols != null) return { ...policy, alpn: applicationProtocols(options.ALPNProtocols) }
  return policy
}

export function serverPolicy(options) {
  if (!options || typeof options !== 'object') failure('ERR_INVALID_ARG_TYPE', 'Expected TLS options')
  const { min, max, ciphers, alpn } = contexts.get(options) ?? tlsPolicy(options)
  return { min, max, ciphers, alpn, limit: api.CLIENT_RENEG_LIMIT, window: api.CLIENT_RENEG_WINDOW }
}

export function tlsContext(system) {
  const roots = Object.freeze(system.tlsSystemRoots ?? [])
  defaults = system.tlsDefaultCiphers ?? system.tlsCiphers ?? []
  api = {
    SecureContext,
    createSecureContext: (options = {}) => initialize(Object.create(SecureContext.prototype), options),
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
      if (type === 'default') return selectedRoots ?? (system.tlsCustomContext ? empty : roots)
      failure('ERR_INVALID_ARG_VALUE', 'Unknown certificate store')
    },
    setDefaultCACertificates(values) {
      selectedRoots = parseCertificates(values)
    },
  }
  Object.defineProperty(api, 'rootCertificates', { get: () => bundled, enumerable: true })
  return api
}
