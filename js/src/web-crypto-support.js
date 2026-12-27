// 只核对 WebCrypto 对外开放的操作和参数，不调用算法实现，也不以 node:crypto 的算法清单代替。
const digests = new Map([['SHA-1', 160], ['SHA-256', 256], ['SHA-384', 384], ['SHA-512', 512]])
const curves = new Map([['P-256', 256], ['P-384', 384], ['P-521', 528]])
const encapsulation = new Set(['ML-KEM-512', 'ML-KEM-768', 'ML-KEM-1024'])
const elliptic = new Set(['ECDH', 'ECDSA'])
const rsa = new Set(['RSA-OAEP', 'RSASSA-PKCS1-V1_5'])
const pairs = new Set([...elliptic, ...encapsulation, 'ED25519', 'X25519'])
const aes = new Set(['AES-GCM', 'AES-KW'])
const derivation = new Set(['HKDF', 'PBKDF2'])
const prefix = "Failed to execute 'supports' on 'SubtleCrypto': "

function invalid(message, code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError(prefix + message), { code })
}

function identifier(value, position) {
  if (typeof value === 'symbol') invalid(position + ' argument is a Symbol and cannot be converted to a string.')
  if (position !== '1st' && value !== null && ['object', 'function'].includes(typeof value)) return value
  return ''.concat(value)
}

function algorithmName(input) {
  const value = typeof input === 'string' ? input : input?.name
  return typeof value === 'string' && !/[^\x00-\x7f]/.test(value) ? value.toUpperCase() : ''
}

function byteLength(value) {
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) return value.byteLength
  return -1
}

function hmacLength(input) {
  const bits = digests.get(algorithmName(input.hash))
  if (!bits) return
  const length = input.length
  if (length === undefined) return bits > 256 ? 1024 : 512
  if (Number.isInteger(length) && length > 0 && length <= 0xffffffff && length % 8 === 0) return length
}

function canImport(name, input) {
  if (elliptic.has(name)) return curves.has(input.namedCurve)
  if (rsa.has(name)) return digests.has(algorithmName(input.hash))
  if (name === 'HMAC') return hmacLength(input) !== undefined
  return aes.has(name) || pairs.has(name) || derivation.has(name)
}

function canExport(name) {
  return aes.has(name) || pairs.has(name) || rsa.has(name) || name === 'HMAC'
}

function canDerive(name, input, length, CryptoKey) {
  if (name === 'ECDH' || name === 'X25519') {
    const peer = input.public
    if (!(peer instanceof CryptoKey) || peer.type !== 'public') return false
    const metadata = peer.algorithm
    if (algorithmName(metadata) !== name) return false
    const max = name === 'X25519' ? 256 : curves.get(metadata.namedCurve)
    return max !== undefined && (length === null || length <= max && length % 8 === 0)
  }
  if (!derivation.has(name) || !length || length % 8 !== 0) return false
  const bits = digests.get(algorithmName(input.hash))
  if (!bits || byteLength(input.salt) < 0) return false
  if (name === 'HKDF') {
    const size = byteLength(input.info)
    return size >= 0 && size <= 1024 && length <= 255 * bits
  }
  const iterations = input.iterations
  return Number.isInteger(iterations) && iterations >= 1 && iterations <= 0x7fffffff
}

function canEncrypt(name, input) {
  if (name === 'RSA-OAEP') {
    const label = input.label
    return label === undefined || byteLength(label) >= 0
  }
  if (name !== 'AES-GCM') return false
  // 现有 WebCrypto 适配器只处理 128 位标签，底层流接口要求至少 8 字节的 IV。
  const { additionalData, iv, tagLength } = input
  return byteLength(iv) >= 8 && (tagLength === undefined || tagLength === 128) &&
    (additionalData === undefined || byteLength(additionalData) >= 0)
}

function query(operation, input, length, extra, CryptoKey) {
  // 先校验目标算法。拒绝时不应读取主参数字典中的访问器。
  if (operation === 'deriveKey') {
    const target = algorithmName(extra)
    const size = target === 'HMAC' ? hmacLength(extra) : aes.has(target) ? extra.length : undefined
    if (target !== 'HMAC' && ![128, 192, 256].includes(size)) return false
    return size !== undefined && canDerive(algorithmName(input), input, size, CryptoKey)
  }
  if (extra !== undefined && (operation === 'wrapKey' || operation === 'unwrapKey')) {
    const target = algorithmName(extra)
    if (!(operation === 'wrapKey' ? canExport(target) : canImport(target, extra))) return false
  }
  const name = algorithmName(input)
  switch (operation) {
    case 'digest': return digests.has(name)
    case 'importKey': return canImport(name, input)
    case 'exportKey': return canExport(name)
    case 'getPublicKey': return pairs.has(name) || rsa.has(name)
    case 'generateKey':
      if (aes.has(name)) return [128, 192, 256].includes(input.length)
      if (name === 'HMAC') return hmacLength(input) !== undefined
      if (elliptic.has(name)) return curves.has(input.namedCurve)
      return pairs.has(name)
    case 'sign':
    case 'verify':
      if (name === 'ECDSA') return digests.has(algorithmName(input.hash))
      return name === 'HMAC' || name === 'ED25519' || name === 'RSASSA-PKCS1-V1_5'
    case 'encrypt':
    case 'decrypt': return canEncrypt(name, input)
    case 'wrapKey':
    case 'unwrapKey': return name === 'AES-KW' || canEncrypt(algorithmName(input), input)
    case 'deriveBits': return canDerive(name, input, length, CryptoKey)
    case 'encapsulateBits':
    case 'decapsulateBits': return encapsulation.has(name)
    case 'encapsulateKey':
    case 'decapsulateKey': {
      if (!encapsulation.has(name)) return false
      if (extra === undefined) return true
      const target = algorithmName(extra)
      if (target === 'HMAC') return hmacLength(extra) !== undefined && (extra.length === undefined || extra.length === 256)
      return aes.has(target) || derivation.has(target)
    }
    default: return false
  }
}

export function supportsOperation(args, methods, CryptoKey) {
  if (args.length < 2) invalid('2 arguments required, but only ' + args.length + ' present.', 'ERR_MISSING_ARGS')
  const operation = identifier(args[0], '1st')
  const input = identifier(args[1], '2nd')
  const parameter = args[2]
  let length = null
  let extra
  if (typeof parameter === 'number') {
    if (!Number.isFinite(parameter)) invalid('3rd argument is not a finite number.')
    length = Math.trunc(parameter)
    if (length < 0 || length > 0xffffffff) {
      invalid('3rd argument is outside the expected range of 0 to 4294967295.', 'ERR_OUT_OF_RANGE')
    }
  } else if (parameter != null) extra = identifier(parameter, '3rd')
  // 参数的 Web IDL 转换错误需要同步抛出。操作不支持或参数字典不合要求时只返回 false。
  if (!Object.hasOwn(methods, operation)) return false
  try {
    return query(operation, input, length, extra, CryptoKey)
  } catch {
    return false
  }
}
