import { createObjectURL, resolveObjectURL, revokeObjectURL } from './local-urls'
import { markAsUntransferable, protectTransfers } from './transfer'
import { invalidArgumentType } from './platform-operations'
import { bounds, checkInteger, installNumbers, outOfRange } from './buffer-numbers'
import { installByteRanges, typedArrayName } from './buffer-ranges'
import { inspect } from 'node-inspect-extracted'

const arrayLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
const sharedLength = typeof SharedArrayBuffer === 'function'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get
  : undefined

// 宿主可以传入来自另一执行环境的缓冲区。用内建访问器检查内部槽，避免依赖原型身份或可伪造的标签。
function isStorage(value) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || Array.isArray(value)) return false
  try {
    arrayLength.call(value)
    return true
  } catch {
    if (!sharedLength) return false
  }
  try {
    sharedLength.call(value)
    return true
  } catch {
    return false
  }
}

function view(input) {
  if (typedArrayName(input)) {
    return input.byteLength ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array()
  }
  if (isStorage(input)) return input.byteLength ? new Uint8Array(input) : new Uint8Array()
  invalidArgumentType('input', 'an instance of ArrayBuffer, Buffer, or TypedArray', input)
}

function unknownEncoding(value) {
  const label = typeof value === 'object' && value !== null ? inspect(value) : String(value)
  throw Object.assign(new TypeError('Unknown encoding: ' + label), { code: 'ERR_UNKNOWN_ENCODING' })
}

function byteIndex(value) {
  const index = Math.trunc(value) || 0
  if (index < 0) throw Object.assign(new RangeError('Index out of range'), { code: 'ERR_OUT_OF_RANGE' })
  return index
}

function checkString(value) {
  if (typeof value !== 'string') throw Object.assign(new TypeError('argument must be a string'), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 每个未配对的代理码元都编码为一个替代字符，包括连续的高代理项。
function utf8Length(text) {
  let length = text.length
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) continue
    length += code < 0x800 ? 1 : 2
    if ((code & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++
  }
  return length
}

function invalidSource(value) {
  const expected = 'The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object.'
  let received
  if (value == null) received = String(value)
  else if (typeof value === 'function') received = 'function ' + value.name
  else if (typeof value !== 'object') received = 'type ' + typeof value + ' (' + inspect(value) + ')'
  else received = value.constructor?.name ? 'an instance of ' + value.constructor.name : inspect(value, { depth: -1 })
  throw Object.assign(new TypeError(expected + ' Received ' + received), { code: 'ERR_INVALID_ARG_TYPE' })
}

function transcodeError(code, errno) {
  throw Object.assign(new Error('Unable to transcode Buffer [' + code + ']'), { code, errno })
}

function transcodeEncoding(value) {
  if (value == null || value === '') return 'utf8'
  if ([4, 5, 6, 7, 8].includes(value.length)) {
    switch (String.prototype.toLowerCase.call(value)) {
      case 'utf8':
      case 'utf-8': return 'utf8'
      case 'utf16le':
      case 'utf-16le':
      case 'ucs2':
      case 'ucs-2': return 'utf16le'
      case 'binary':
      case 'latin1': return 'latin1'
      case 'ascii': return 'ascii'
    }
  }
  transcodeError('U_ILLEGAL_ARGUMENT_ERROR', 1)
}

function transcodeText(data, from, to) {
  if (from === 'ascii' || from === 'latin1') {
    const value = Buffer.from(data).toString('latin1')
    // Node 直接把单字节扩展到 UTF-16LE。其他目标使用 ASCII 解码的替代字符，不能截断最高位。
    return from === 'ascii' && to !== 'utf16le' ? value.replace(/[\x80-\xff]/g, '\uFFFD') : value
  }
  // UTF-16LE 转成其他编码时只消费完整码元。两个 Unicode 编码互转使用严格解码。
  const fatal = from !== to && (to === 'utf8' || to === 'utf16le')
  if (from === 'utf16le' && to !== from && data.length % 2) data = data.subarray(0, -1)
  if (fatal && !data.length) transcodeError('U_INVALID_CHAR_FOUND', 10)
  const decoder = new TextDecoder(from === 'utf8' ? 'utf-8' : 'utf-16le', { ignoreBOM: true, fatal })
  try {
    return decoder.decode(data)
  } catch (error) {
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') transcodeError('U_INVALID_CHAR_FOUND', 10)
    throw error
  }
}

function transcode(input, from, to) {
  if (typedArrayName(input) !== 'Uint8Array') invalidArgumentType('source', 'an instance of Buffer or Uint8Array', input)
  if (!input.length) return Buffer.alloc(0)
  from = transcodeEncoding(from)
  to = transcodeEncoding(to)
  const text = transcodeText(view(input), from, to)
  // 转码结果独占恰好容纳输出的存储。对于目标编码无法表示的字符，ICU 略过默认可忽略码点，其他按码点替换。
  if (to === 'ascii' || to === 'latin1') {
    const limit = to === 'ascii' ? 127 : 255
    const output = Buffer.alloc(text.length)
    let size = 0
    for (const char of text) {
      const code = char.codePointAt(0)
      if (code <= limit) output[size++] = code
      else if (!/\p{Default_Ignorable_Code_Point}/u.test(char)) output[size++] = 63
    }
    return size === output.length ? output : Buffer.from(output.buffer.slice(0, size))
  }
  const result = Buffer.alloc(Buffer.byteLength(text, to))
  result.write(text, to)
  return result
}

export function installBuffer(api) {
  const native = api.Buffer
  const prototype = native.prototype
  const warnings = new Set()
  function deprecated(code, message) {
    if (warnings.has(code) || !globalThis.process || process.noDeprecation) return
    warnings.add(code)
    const warning = Object.assign(new Error(message), { name: 'DeprecationWarning', code })
    process.emitWarning(warning)
  }
  function create(input, encoding, length) {
    deprecated('DEP0005', 'Buffer() is deprecated due to security and usability issues. ' +
      'Please use the Buffer.alloc(), Buffer.allocUnsafe(), or Buffer.from() methods instead.')
    if (typeof input !== 'number') return Buffer.from(input, encoding, length)
    if (typeof encoding === 'string') invalidArgumentType('string', 'of type string', input)
    return Buffer.alloc(input)
  }
  // 调用和 new 使用相同的分配与输入校验，保留流模块等已持有的原型及静态方法。
  const Buffer = new Proxy(native, {
    apply: (_, self, args) => create(...args),
    construct: (_, args) => create(...args),
  })
  api.Buffer = globalThis.Buffer = prototype.constructor = Buffer
  Buffer.isBuffer = value => value instanceof native
  function FastBuffer(...args) {
    return Object.setPrototypeOf(new Uint8Array(...args), prototype)
  }
  Object.defineProperty(FastBuffer, 'name', { value: 'FastBuffer' })
  FastBuffer.prototype = prototype
  Object.setPrototypeOf(FastBuffer, Uint8Array)
  Object.defineProperty(Buffer, Symbol.species, { configurable: true, get: () => FastBuffer })
  const maximum = api.constants.MAX_LENGTH
  function sizeOf(size) {
    if (typeof size !== 'number') invalidArgumentType('size', 'of type number', size)
    if (!(size >= 0 && size <= maximum)) outOfRange('size', '>= 0 && <= ' + maximum, size)
    return Math.trunc(size)
  }
  function SlowBuffer(length) {
    return Buffer.allocUnsafeSlow(length)
  }
  Object.setPrototypeOf(SlowBuffer, Uint8Array)
  Object.setPrototypeOf(SlowBuffer.prototype, Uint8Array.prototype)
  // 兼容入口保留原始构造器的静态继承链与实例原型，只有经过公开入口时发出弃用提示。
  api.SlowBuffer = function deprecatedSlowBuffer(length) {
    deprecated('DEP0030', 'SlowBuffer() is deprecated. Please use Buffer.allocUnsafeSlow()')
    return SlowBuffer(length)
  }
  Object.defineProperty(SlowBuffer, 'name', { value: 'SlowBuffer' })
  Object.defineProperty(api.SlowBuffer, 'name', { value: 'deprecated' })
  api.SlowBuffer.prototype = SlowBuffer.prototype
  Object.setPrototypeOf(api.SlowBuffer, SlowBuffer)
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
  prototype.inspect = function (depth, options) {
    const limit = Math.min(this.length, inspectLength)
    const extra = this.length - limit
    const bytes = prototype.toString.call(this, 'hex', 0, Math.floor(limit)).match(/../g)?.join(' ') ?? ''
    const suffix = extra ? ' ... ' + extra + ' more byte' + (extra === 1 ? '' : 's') : ''
    const parts = bytes || suffix ? [bytes + suffix] : []
    for (const key of Object.keys(this)) {
      if (/^(0|[1-9]\d*)$/.test(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(this, key)
      parts.push(key + ': ' + (descriptor.get ? '[Getter]' : inspect(descriptor.value, options)))
    }
    return '<' + (this.constructor?.name ?? 'Buffer') + ' ' + parts.join(', ') + '>'
  }
  prototype[Symbol.for('nodejs.util.inspect.custom')] = prototype.inspect
  const from = Buffer.from
  // 使用原生视图保留完整长度，避免浏览器兼容包的 32 位长度截断。
  const allocate = length => new FastBuffer(length)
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
  Buffer.alloc = (size, fill, encoding) => {
    const result = allocate(sizeOf(size))
    if (result.length && fill !== undefined && fill !== 0) result.fill(fill, 0, result.length, encoding)
    return result
  }
  Buffer.allocUnsafeSlow = size => allocate(sizeOf(size))
  Buffer.allocUnsafe = size => {
    size = sizeOf(size)
    return pooled(size) ?? allocate(size)
  }
  const write = prototype.write
  const toString = prototype.toString
  const byteLength = Buffer.byteLength
  const isEncoding = Buffer.isEncoding
  const url64 = encoding => typeof encoding === 'string' && encoding.toLowerCase() === 'base64url'
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  Buffer.from = (input, encoding, length) => {
    // 从 ArrayBuffer 建立的视图必须继续指向调用者的内存，只有复制输入时才从池内分配。
    if (isStorage(input)) {
      let size
      try {
        size = input.byteLength
      } catch {
        invalidSource(input)
      }
      const offset = +encoding || 0
      if (offset > size) bounds('offset')
      if (length === undefined) return new FastBuffer(input, offset)
      length = Math.max(0, +length || 0)
      if (offset + length > size) bounds('length')
      return new FastBuffer(input, offset, length)
    }
    if (typeof input === 'string') {
      if (typeof encoding !== 'string' || !encoding || /^utf-?8$/i.test(encoding)) {
        const result = Buffer.allocUnsafe(utf8Length(input))
        if (result.length) encoder.encodeInto(input, result)
        return result
      }
      if (!Buffer.isEncoding(encoding)) unknownEncoding(encoding)
    } else {
      if (!input || typeof input !== 'object') invalidSource(input)
      const value = input.valueOf?.()
      if (value != null && value !== input && (typeof value === 'object' || typeof value === 'string')) {
        return Buffer.from(value, encoding, length)
      }
      if (typedArrayName(input) === 'Uint8Array') {
        const result = pooled(input.byteLength) ?? allocate(input.byteLength)
        if (input.byteLength) result.set(input)
        return result
      }
      const size = input.length
      if (size === undefined) {
        if (isStorage(input.buffer)) return Buffer.alloc(0)
        if (input.type === 'Buffer' && Array.isArray(input.data)) return Buffer.from(input.data)
        const text = input[Symbol.toPrimitive]?.('string')
        if (typeof text === 'string') return Buffer.from(text, encoding)
        invalidSource(input)
      }
      if (typeof size !== 'number' || !(size > 0)) return Buffer.alloc(0)
      const result = Buffer.allocUnsafe(size)
      for (let i = 0; i < result.length; i++) result[i] = input[i]
      return result
    }
    const bytes = from(input, url64(encoding) ? 'base64' : encoding)
    const result = pooled(bytes.length)
    if (!result) return bytes
    result.set(bytes)
    return result
  }
  Buffer.isEncoding = encoding => typeof encoding === 'string' && (url64(encoding) || isEncoding(encoding))
  Buffer.byteLength = (input, encoding) => {
    if (typeof input !== 'string') {
      if (isStorage(input) || ArrayBuffer.isView(input)) return input.byteLength
      invalidArgumentType('string', 'of type string or an instance of Buffer or ArrayBuffer', input)
    }
    if (!Buffer.isEncoding(encoding) || /^utf-?8$/i.test(encoding)) return utf8Length(input)
    // Node 按输入字符数估算 Base64 字节数，只扣除末尾的填充，不执行实际解码。
    if (typeof encoding === 'string' && /^base64(?:url)?$/i.test(encoding)) {
      const padding = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0
      return Math.floor((input.length - padding) * 3 / 4)
    }
    return byteLength(input, encoding)
  }
  // 字符串和视图按编码字节循环填充，末段允许截断。空字符串填零，非空但不能解码的模式报错。
  prototype.fill = function (value, offset, end, encoding) {
    if (typeof value === 'string') {
      if (typeof offset === 'string') {
        encoding = offset
        offset = undefined
      } else if (typeof end === 'string') {
        encoding = end
        end = undefined
      }
      if (encoding != null && typeof encoding !== 'string') invalidArgumentType('encoding', 'of type string', encoding)
      if (encoding && !Buffer.isEncoding(encoding)) unknownEncoding(encoding)
      if (!value.length) value = 0
    }
    if (offset === undefined) {
      offset = 0
      end = this.length
    } else checkInteger(offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
    if (end === undefined) end = this.length
    else checkInteger(end, 'end', 0, this.length)
    if (offset >= end) return this
    if (end > this.byteLength) bounds()
    if (typeof value !== 'string' && !ArrayBuffer.isView(value)) {
      return Uint8Array.prototype.fill.call(this, value, offset, end)
    }
    const pattern = typeof value === 'string' ? Buffer.from(value, encoding)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    if (!pattern.length) {
      throw Object.assign(new TypeError("The argument 'value' is invalid. Received " + inspect(value)), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    const output = new Uint8Array(this.buffer, this.byteOffset + offset, end - offset)
    output.set(pattern.subarray(0, output.length))
    for (let filled = pattern.length; filled < output.length; filled *= 2) {
      output.copyWithin(filled, 0, filled)
    }
    return this
  }
  prototype.write = function (text, offset, length, encoding) {
    if (offset === undefined) {
      offset = 0
      encoding = 'utf8'
      length = this.length
    } else if (typeof offset === 'string' && length === undefined) {
      encoding = offset
      offset = 0
      length = this.length
    } else {
      checkInteger(offset, 'offset', 0, this.length)
      if (typeof length === 'string') {
        encoding = length
        length = undefined
      }
      if (length !== undefined) checkInteger(length, 'length', 0, this.length)
      length = Math.min(length ?? this.length, this.length - offset)
    }
    if (!encoding) encoding = 'utf8'
    if (!Buffer.isEncoding(encoding)) unknownEncoding(encoding)
    checkString(text)
    if (!length) return 0
    if (/^utf-?8$/i.test(encoding)) {
      const target = new Uint8Array(this.buffer, this.byteOffset + offset, length)
      return encoder.encodeInto(text, target).written
    }
    if (/^hex$/i.test(encoding)) {
      let i = 0
      for (; i < length && 2 * i + 1 < text.length; i++) {
        const pair = text.slice(2 * i, 2 * i + 2)
        if (!/^[\da-f]{2}$/i.test(pair)) break
        this[offset + i] = parseInt(pair, 16)
      }
      return i
    }
    if (/^(ucs-?2|utf-?16le)$/i.test(encoding)) length -= length % 2
    return write.call(this, text, offset, length, url64(encoding) ? 'base64' : encoding)
  }
  prototype.toString = function (encoding, start, end) {
    start = Math.max(0, Math.trunc(start) || 0)
    end = end === undefined ? this.length : Math.min(this.length, Math.trunc(end) || 0)
    if (start >= end) return ''
    const name = encoding === undefined ? 'utf8' : '' + encoding
    if (!Buffer.isEncoding(name)) unknownEncoding(encoding)
    if (/^utf-?8$/i.test(name)) {
      return decoder.decode(new Uint8Array(this.buffer, this.byteOffset + start, end - start))
    }
    if (!url64(name)) return toString.call(this, name, start, end)
    return toString.call(this, 'base64', start, end).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  }
  prototype.toLocaleString = prototype.toString
  prototype.subarray = function (start, end) {
    const slice = new Uint8Array(this.buffer, this.byteOffset, this.byteLength).subarray(start, end)
    return new FastBuffer(slice.buffer, slice.byteOffset, slice.byteLength)
  }
  prototype.slice = function (start, end) {
    return this.subarray(start, end)
  }
  Buffer.of = (...values) => from(values)
  Buffer.copyBytesFrom = (array, offset, length) => {
    if (!typedArrayName(array)) invalidArgumentType('view', 'an instance of TypedArray', array)
    if (!array.length) return Buffer.alloc(0)
    if (offset === undefined) offset = 0
    checkInteger(offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
    if (offset >= array.length) return Buffer.alloc(0)
    if (length === undefined) length = Math.max(0, array.length - offset)
    checkInteger(length, 'length', 0, Number.MAX_SAFE_INTEGER)
    const width = array.BYTES_PER_ELEMENT
    return Buffer.from(new Uint8Array(array.buffer, array.byteOffset + offset * width, Math.min(length, array.length - offset) * width))
  }
  Buffer.stringLength = (input, encoding = 'utf8') => {
    const data = view(input)
    if (typeof encoding !== 'string') invalidArgumentType('encoding', 'of type string', encoding)
    if (!Buffer.isEncoding(encoding)) unknownEncoding(encoding)
    switch (encoding.toLowerCase().replace('-', '')) {
      case 'utf8': return decoder.decode(data).length
      case 'utf16le':
      case 'ucs2': return Math.floor(data.length / 2)
      case 'hex': return data.length * 2
      case 'base64': return Math.ceil(data.length / 3) * 4
      case 'base64url': return Math.ceil(data.length * 4 / 3)
      default: return data.length
    }
  }
  for (const name of ['ascii', 'base64', 'base64url', 'hex', 'latin1', 'ucs2', 'utf8']) {
    prototype[name + 'Slice'] = function (start, end) {
      if (!this.length) return ''
      start = byteIndex(start)
      end = end === undefined ? this.length : byteIndex(end)
      if (end <= start) return ''
      if (end > this.length) throw Object.assign(new RangeError('Index out of range'), { code: 'ERR_OUT_OF_RANGE' })
      return prototype.toString.call(this, name, start, end)
    }
    // 直接字符串写入先检查原始数值。其余编码按整数下标定位，允许截断到剩余空间。
    const strict = name === 'ascii' || name === 'latin1' || name === 'utf8'
    prototype[name + 'Write'] = function (text, offset, length) {
      if (strict) {
        offset = offset === undefined ? 0 : Number(offset)
        if (offset < 0 || offset > this.length) bounds('offset')
        length = length === undefined ? this.length - offset : Number(length)
        if (length < 0 || length > this.length - offset) bounds('length')
        offset = byteIndex(offset)
        length = byteIndex(length)
      } else {
        checkString(text)
        offset = byteIndex(offset)
        if (offset > this.length) bounds('offset')
        const available = this.length - offset
        length = length === undefined ? available : Math.min(byteIndex(length), available)
      }
      return prototype.write.call(this, text, offset, length, name)
    }
  }
  installNumbers(prototype)
  installByteRanges(Buffer, maximum, unknownEncoding)
  api.isAscii = value => view(value).every(byte => byte < 128)
  api.isUtf8 = value => {
    const data = view(value)
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(data)
      return true
    } catch {
      return false
    }
  }

  URL.createObjectURL = createObjectURL
  URL.revokeObjectURL = revokeObjectURL
  api.resolveObjectURL = resolveObjectURL
  api.transcode = transcode
  api.kStringMaxLength = api.constants.MAX_STRING_LENGTH = NODE_MAX_STRING_LENGTH
}
