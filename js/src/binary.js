import { createObjectURL, resolveObjectURL, revokeObjectURL } from './local-urls'
import { markAsUntransferable, protectTransfers } from './transfer'

function view(input) {
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  throw Object.assign(new TypeError('Expected an ArrayBuffer or typed array'), { code: 'ERR_INVALID_ARG_TYPE' })
}

function transcode(input, from, to) {
  const aliases = { 'utf-8': 'utf8', 'utf-16le': 'utf16le', 'ucs-2': 'utf16le', ucs2: 'utf16le', binary: 'latin1' }
  const normalize = value => aliases[value.toLowerCase()] ?? value.toLowerCase()
  from = normalize(from)
  to = normalize(to)
  const supported = ['ascii', 'latin1', 'utf8', 'utf16le']
  if (!supported.includes(from) || !supported.includes(to)) {
    throw Object.assign(new Error('Unsupported conversion'), { code: 'U_ILLEGAL_ARGUMENT_ERROR' })
  }
  const data = view(input)
  const text = from === 'utf8' || from === 'utf16le'
    ? new TextDecoder(from === 'utf8' ? 'utf-8' : 'utf-16le', { ignoreBOM: true }).decode(data)
    : Buffer.from(data).toString(from)
  if (to === 'ascii' || to === 'latin1') {
    const limit = to === 'ascii' ? 127 : 255
    return Buffer.from(Array.from(text, char => char.codePointAt(0) <= limit ? char.codePointAt(0) : 63))
  }
  return Buffer.from(text, to)
}

export function installBuffer(api) {
  const { Buffer } = api
  function SlowBuffer(length) {
    if (typeof length !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (length < 0 || length > api.kMaxLength) throw Object.assign(new RangeError('Invalid length'), { code: 'ERR_OUT_OF_RANGE' })
    return Buffer.allocUnsafeSlow(length)
  }
  Object.setPrototypeOf(SlowBuffer, Uint8Array)
  Object.setPrototypeOf(SlowBuffer.prototype, Uint8Array.prototype)
  api.SlowBuffer = SlowBuffer
  const prototype = Buffer.prototype
  let inspectLength = api.INSPECT_MAX_BYTES
  Object.defineProperty(api, 'INSPECT_MAX_BYTES', {
    enumerable: true, configurable: true,
    get: () => inspectLength,
    set(value) {
      if (typeof value !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
      if (!(value >= 0)) throw Object.assign(new RangeError('Expected a nonnegative number'), { code: 'ERR_OUT_OF_RANGE' })
      inspectLength = value
    },
  })
  prototype.inspect = function () {
    const limit = Math.min(this.length, inspectLength)
    const extra = this.length - limit
    const bytes = this.subarray(0, Math.floor(limit)).toString('hex').match(/../g)?.join(' ') ?? ''
    const suffix = extra ? ' ... ' + extra + ' more byte' + (extra === 1 ? '' : 's') : ''
    return '<Buffer ' + bytes + suffix + '>'
  }
  prototype[Symbol.for('nodejs.util.inspect.custom')] = prototype.inspect
  const from = Buffer.from
  const allocate = Buffer.allocUnsafe
  Buffer.poolSize = NODE_BUFFER_POOL_SIZE
  protectTransfers()
  let pool
  let cursor = 0
  function pooled(size) {
    if (size <= 0 || size >= (Buffer.poolSize >>> 1) || !Number.isSafeInteger(size)) return
    if (!pool || cursor + size > pool.byteLength) {
      pool = new ArrayBuffer(Buffer.poolSize)
      markAsUntransferable(pool)
      cursor = 0
    }
    const result = from(pool, cursor, size)
    cursor += Math.ceil(size / 8) * 8
    return result
  }
  Buffer.allocUnsafe = size => pooled(size) ?? allocate(size)
  const write = prototype.write
  const toString = prototype.toString
  const byteLength = Buffer.byteLength
  const isEncoding = Buffer.isEncoding
  const url64 = encoding => typeof encoding === 'string' && encoding.toLowerCase() === 'base64url'
  Buffer.from = (input, encoding, length) => {
    // 从 ArrayBuffer 建立的视图必须继续指向调用者的内存，只有复制输入时才从池内分配。
    if (input instanceof Uint8Array) {
      const result = pooled(input.length)
      if (result) {
        result.set(input)
        return result
      }
    }
    const bytes = from(input, url64(encoding) ? 'base64' : encoding, length)
    if (typeof input !== 'string' && !Array.isArray(input) && !ArrayBuffer.isView(input)) return bytes
    const result = pooled(bytes.length)
    if (!result) return bytes
    result.set(bytes)
    return result
  }
  Buffer.isEncoding = encoding => url64(encoding) || isEncoding(encoding)
  Buffer.byteLength = (input, encoding) => {
    // Node 按输入字符数估算 Base64 字节数，只扣除末尾的填充，不执行实际解码。
    if (typeof input === 'string' && typeof encoding === 'string' && /^base64(?:url)?$/i.test(encoding)) {
      const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0
      return Math.floor((input.length - padding) * 3 / 4)
    }
    return byteLength(input, encoding)
  }
  prototype.write = function (...args) {
    for (let i = 1; i < args.length; i++) if (url64(args[i])) args[i] = 'base64'
    return write.apply(this, args)
  }
  prototype.toString = function (encoding, start, end) {
    if (!url64(encoding)) return toString.call(this, encoding, start, end)
    return toString.call(this, 'base64', start, end).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  }
  Buffer.of = (...values) => from(values)
  Buffer.copyBytesFrom = (array, offset = 0, length) => {
    if (!ArrayBuffer.isView(array) || array instanceof DataView) throw new TypeError('Expected a typed array')
    if (length === undefined) length = Math.max(0, array.length - offset)
    if (![offset, length].every(value => Number.isSafeInteger(value) && value >= 0)) throw new RangeError('Invalid byte range')
    return Buffer.from(view(array.subarray(offset, offset + length)))
  }
  Buffer.stringLength = (input, encoding = 'utf8') => {
    if (!Buffer.isEncoding(encoding)) throw Object.assign(new TypeError('Unknown encoding'), { code: 'ERR_UNKNOWN_ENCODING' })
    const data = view(input)
    if (/^utf-?8$/i.test(encoding)) return new TextDecoder('utf-8', { ignoreBOM: true }).decode(data).length
    return Buffer.from(data).toString(encoding).length
  }
  for (const name of ['ascii', 'base64', 'base64url', 'hex', 'latin1', 'ucs2', 'utf8']) {
    prototype[name + 'Slice'] = function (start, end) {
      return this.toString(name, start, end)
    }
    prototype[name + 'Write'] = function (text, offset = 0, length = this.length - offset) {
      return this.write(text, offset, length, name)
    }
  }
  for (const order of ['BE', 'LE']) {
    for (const op of ['read', 'write']) prototype[op + 'BigUint64' + order] = prototype[op + 'BigUInt64' + order]
  }

  URL.createObjectURL = createObjectURL
  URL.revokeObjectURL = revokeObjectURL
  api.resolveObjectURL = resolveObjectURL
  api.transcode = transcode
  api.kStringMaxLength = api.constants.MAX_STRING_LENGTH = NODE_MAX_STRING_LENGTH
}
