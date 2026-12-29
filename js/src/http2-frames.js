import { Buffer } from '@jspm/core/nodelibs/buffer'

// RFC 9113 §3–6。只处理线路格式，流状态、窗口和对端 SETTINGS 由所属会话维护。
export const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')
export const FRAME = {
  DATA: 0, HEADERS: 1, PRIORITY: 2, RST_STREAM: 3, SETTINGS: 4, PUSH_PROMISE: 5, PING: 6,
  GOAWAY: 7, WINDOW_UPDATE: 8, CONTINUATION: 9, ALTSVC: 10, ORIGIN: 12, PRIORITY_UPDATE: 16,
}
export const FLAGS = { ACK: 1, END_STREAM: 1, END_HEADERS: 4, PADDED: 8, PRIORITY: 32 }

function protocol(message, errno = 1) {
  throw Object.assign(new Error(message), { code: 'ERR_HTTP2_ERROR', errno })
}

function sizeError() {
  protocol('Invalid HTTP/2 frame size', 6)
}

function compressionError() {
  protocol('Invalid HPACK header block', 9)
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return Buffer.from(value)
}

function uint(value, max) {
  if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError('Invalid HTTP/2 integer')
  return value
}

export function frame(type, flags, streamId, payload = Buffer.alloc(0)) {
  const body = asBuffer(payload)
  if (body.length > 0xffffff) sizeError()
  const packet = Buffer.allocUnsafe(9 + body.length)
  packet.writeUIntBE(body.length, 0, 3)
  packet[3] = uint(type, 255)
  packet[4] = uint(flags, 255)
  packet.writeUInt32BE(uint(streamId, 0x7fffffff), 5)
  packet.set(body, 9)
  return packet
}

export function headersFrames(streamId, block, { endStream = false, maxFrameSize = 16384, promisedStreamId, priority } = {}) {
  const data = asBuffer(block)
  const push = promisedStreamId !== undefined
  const prefix = Buffer.alloc(push ? 4 : priority ? 5 : 0)
  if (!maxFrameSize || uint(maxFrameSize, 0xffffff) < prefix.length) sizeError()
  let type = push ? FRAME.PUSH_PROMISE : FRAME.HEADERS
  let flags = endStream && !push ? FLAGS.END_STREAM : 0
  if (push) {
    prefix.writeUInt32BE(uint(promisedStreamId, 0x7fffffff), 0)
  } else if (priority) {
    flags |= FLAGS.PRIORITY
    prefix.writeUInt32BE(uint(priority.parent ?? 0, 0x7fffffff) + (priority.exclusive ? 0x80000000 : 0), 0)
    prefix[4] = uint((priority.weight ?? 16) - 1, 255)
  }
  const packets = []
  let start = 0
  do {
    const extra = type === FRAME.CONTINUATION ? 0 : prefix.length
    const end = Math.min(start + maxFrameSize - extra, data.length)
    const fragment = data.subarray(start, end)
    if (end === data.length) flags |= FLAGS.END_HEADERS
    packets.push(frame(type, flags, streamId, extra ? Buffer.concat([prefix, fragment]) : fragment))
    type = FRAME.CONTINUATION
    flags = 0
    start = end
  } while (start < data.length)
  return packets.length === 1 ? packets[0] : Buffer.concat(packets)
}

function validateFrame(type, flags, streamId, length) {
  switch (type) {
    case FRAME.DATA:
    case FRAME.HEADERS:
    case FRAME.PRIORITY:
    case FRAME.RST_STREAM:
    case FRAME.PUSH_PROMISE:
    case FRAME.CONTINUATION:
      if (!streamId) protocol('Expected a nonzero stream identifier')
      break
    case FRAME.SETTINGS:
    case FRAME.PING:
    case FRAME.GOAWAY:
      if (streamId) protocol('Expected a connection frame')
      break
  }
  if (type === FRAME.SETTINGS && (length % 6 || (flags & FLAGS.ACK) && length)) sizeError()
  if (type === FRAME.PING && length !== 8) sizeError()
  if (type === FRAME.GOAWAY && length < 8) sizeError()
  if (type === FRAME.PRIORITY && length !== 5) sizeError()
  if ((type === FRAME.RST_STREAM || type === FRAME.WINDOW_UPDATE) && length !== 4) sizeError()
}

function extractFields(item) {
  const { type, flags, payload } = item
  if (type !== FRAME.DATA && type !== FRAME.HEADERS && type !== FRAME.PUSH_PROMISE) return
  if (type === FRAME.DATA) item.flowLength = payload.length
  let start = 0
  let end = payload.length
  if (flags & FLAGS.PADDED) {
    if (!end) sizeError()
    end -= payload[start++]
    if (end < start) protocol('Invalid HTTP/2 frame padding')
  }
  if (type === FRAME.PUSH_PROMISE) {
    if (start + 4 > end) sizeError()
    item.promisedStreamId = payload.readUInt32BE(start) & 0x7fffffff
    if (!item.promisedStreamId) protocol('Invalid promised stream identifier')
    start += 4
  } else if (type === FRAME.HEADERS && flags & FLAGS.PRIORITY) {
    if (start + 5 > end) sizeError()
    const dependency = payload.readUInt32BE(start)
    item.priority = { exclusive: !!(dependency & 0x80000000), parent: dependency & 0x7fffffff, weight: payload[start + 4] + 1 }
    start += 5
  }
  item.payload = payload.subarray(start, end)
}

export class FrameDecoder {
  #callback
  #onFrame
  #preface
  #header = Buffer.allocUnsafe(9)
  #filled = 0
  #item
  #pending

  constructor(callback, { preface = false, maxFrameSize = 16384, onFrame } = {}) {
    this.#callback = callback
    this.#onFrame = onFrame
    this.#preface = preface ? 0 : PREFACE.length
    this.maxFrameSize = maxFrameSize
  }

  #begin() {
    const length = this.#header.readUIntBE(0, 3)
    const type = this.#header[3]
    const flags = this.#header[4]
    const streamId = this.#header.readUInt32BE(5) & 0x7fffffff
    if (length > this.maxFrameSize) sizeError()
    if (this.#pending) {
      if (type !== FRAME.CONTINUATION || streamId !== this.#pending.item.streamId) {
        protocol('Expected CONTINUATION on the same stream')
      }
    } else if (type === FRAME.CONTINUATION) protocol('Unexpected CONTINUATION frame')
    validateFrame(type, flags, streamId, length)
    this.#item = { type, flags, streamId, payload: Buffer.allocUnsafe(length) }
    this.#filled = 0
  }

  #complete() {
    const item = this.#item
    this.#item = undefined
    this.#filled = 0
    extractFields(item)
    this.#onFrame?.()
    if (item.type === FRAME.CONTINUATION) {
      const { item: first, fragments } = this.#pending
      if (item.payload.length) fragments.push(item.payload)
      if (!(item.flags & FLAGS.END_HEADERS)) return
      this.#pending = undefined
      first.flags |= FLAGS.END_HEADERS
      first.payload = Buffer.concat(fragments)
      this.#callback(first)
    } else if ((item.type === FRAME.HEADERS || item.type === FRAME.PUSH_PROMISE) && !(item.flags & FLAGS.END_HEADERS)) {
      this.#pending = { item, fragments: [item.payload] }
    } else this.#callback(item)
  }

  // 首部和载荷各自按需填充，任意 TCP 分块都只复制当前分片。零长度帧在第九个字节到达时立即交付。
  push(chunk) {
    const input = asBuffer(chunk)
    let offset = 0
    while (offset < input.length && this.#preface < PREFACE.length) {
      if (input[offset++] !== PREFACE[this.#preface++]) protocol('Invalid HTTP/2 connection preface')
    }
    while (offset < input.length) {
      const target = this.#item?.payload ?? this.#header
      const n = Math.min(target.length - this.#filled, input.length - offset)
      target.set(input.subarray(offset, offset + n), this.#filled)
      this.#filled += n
      offset += n
      if (this.#filled !== target.length) return
      if (!this.#item) this.#begin()
      if (this.#item.payload.length === this.#filled) this.#complete()
    }
  }

  end() {
    if (this.#preface !== PREFACE.length || this.#item || this.#filled || this.#pending) {
      protocol('Truncated HTTP/2 stream')
    }
  }
}

// RFC 7541 附录 A。索引从 1 开始，动态表的最新一项紧随静态表。
const fields = [
  [':authority', ''], [':method', 'GET'], [':method', 'POST'], [':path', '/'], [':path', '/index.html'],
  [':scheme', 'http'], [':scheme', 'https'], [':status', '200'], [':status', '204'], [':status', '206'],
  [':status', '304'], [':status', '400'], [':status', '404'], [':status', '500'],
  ['accept-charset', ''], ['accept-encoding', 'gzip, deflate'],
  ...[
    'accept-language', 'accept-ranges', 'accept', 'access-control-allow-origin', 'age', 'allow', 'authorization',
    'cache-control', 'content-disposition', 'content-encoding', 'content-language', 'content-length', 'content-location',
    'content-range', 'content-type', 'cookie', 'date', 'etag', 'expect', 'expires', 'from', 'host', 'if-match',
    'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since', 'last-modified', 'link', 'location',
    'max-forwards', 'proxy-authenticate', 'proxy-authorization', 'range', 'referer', 'refresh', 'retry-after',
    'server', 'set-cookie', 'strict-transport-security', 'transfer-encoding', 'user-agent', 'vary', 'via', 'www-authenticate',
  ].map(name => [name, '']),
]

// RFC 7541 附录 B 的规范 Huffman 码长，按字节 0–255 和 EOS 排列。
const lengths = [
  13, 23, 28, 28, 28, 28, 28, 28, 28, 24, 30, 28, 28, 30, 28, 28,
  28, 28, 28, 28, 28, 28, 30, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  6, 10, 10, 12, 13, 6, 8, 11, 10, 10, 8, 11, 8, 6, 6, 6,
  5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 7, 8, 15, 6, 12, 10,
  13, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 8, 7, 8, 13, 19, 13, 14, 6,
  15, 5, 6, 5, 6, 5, 6, 6, 6, 5, 7, 7, 6, 6, 6, 5,
  6, 7, 6, 5, 5, 6, 7, 7, 7, 7, 7, 15, 11, 14, 13, 28,
  20, 22, 20, 20, 22, 22, 22, 23, 22, 23, 23, 23, 23, 23, 24, 23,
  24, 24, 22, 23, 24, 23, 23, 23, 23, 21, 22, 23, 22, 23, 23, 24,
  22, 21, 20, 22, 22, 23, 23, 21, 23, 22, 22, 24, 21, 22, 23, 23,
  21, 21, 22, 21, 23, 22, 23, 23, 20, 22, 22, 22, 23, 22, 22, 23,
  26, 26, 20, 19, 22, 23, 22, 25, 26, 26, 26, 27, 27, 26, 24, 25,
  19, 21, 26, 27, 27, 26, 27, 24, 21, 21, 26, 26, 28, 27, 27, 27,
  20, 24, 20, 21, 22, 21, 21, 23, 22, 22, 25, 25, 24, 24, 26, 23,
  26, 27, 26, 26, 27, 27, 27, 27, 27, 28, 27, 27, 27, 27, 27, 26,
  30,
]

let alphabet
function huffman() {
  if (alphabet) return alphabet
  const codes = new Uint32Array(lengths.length)
  const root = []
  let code = 0
  for (let bits = 1; bits <= 30; bits++) {
    code *= 2
    for (let value = 0; value < lengths.length; value++) {
      if (lengths[value] !== bits) continue
      let node = root
      for (let shift = bits - 1; shift > 0; shift--) {
        const bit = (code >>> shift) & 1
        node = node[bit] ??= []
      }
      node[code & 1] = value
      codes[value] = code++
    }
  }
  alphabet = { codes, root }
  return alphabet
}

function decompress(data) {
  const { root } = huffman()
  const result = Buffer.allocUnsafe(Math.floor(data.length * 8 / 5))
  let node = root
  let offset = 0
  let suffix = 0
  let bits = 0
  for (const byte of data) {
    for (let shift = 7; shift >= 0; shift--) {
      const bit = (byte >>> shift) & 1
      node = node[bit]
      if (node === undefined || node === 256) compressionError()
      if (typeof node === 'number') {
        result[offset++] = node
        node = root
        suffix = 0
        bits = 0
      } else {
        suffix = (suffix << 1) | bit
        bits++
      }
    }
  }
  // 字符串结尾只允许 EOS 的前 0–7 个比特，不能接受完整 EOS。
  if (bits > 7 || suffix !== (1 << bits) - 1) compressionError()
  return result.toString('latin1', 0, offset)
}

function compress(data) {
  let size = 0
  for (const byte of data) size += lengths[byte]
  if (Math.ceil(size / 8) >= data.length) return data
  const { codes } = huffman()
  const out = Buffer.allocUnsafe(Math.ceil(size / 8))
  let offset = 0
  let pending = 0
  let bits = 0
  for (const byte of data) {
    // 最长码为 30 位，拼接上一字节余位时超过 32 位，不能用 JS 位移代替乘法。
    pending = pending * 2 ** lengths[byte] + codes[byte]
    bits += lengths[byte]
    while (bits >= 8) {
      bits -= 8
      const unit = 2 ** bits
      out[offset++] = Math.floor(pending / unit)
      pending %= unit
    }
  }
  if (bits) out[offset] = (pending << (8 - bits)) | (255 >>> bits)
  return out
}

function integer(value, bits, flags) {
  const mask = (1 << bits) - 1
  if (value < mask) return Buffer.of(flags | value)
  const bytes = [flags | mask]
  value -= mask
  while (value >= 128) {
    bytes.push(128 | (value & 127))
    value = Math.floor(value / 128)
  }
  bytes.push(value)
  return Buffer.from(bytes)
}

function literal(parts, value, useHuffman) {
  const bytes = Buffer.from(value, 'latin1')
  const data = useHuffman ? compress(bytes) : bytes
  parts.push(integer(data.length, 7, data === bytes ? 0 : 128), data)
}

class Reader {
  constructor(input) {
    this.data = asBuffer(input)
    this.offset = 0
  }

  integer(bits) {
    const mask = (1 << bits) - 1
    if (this.offset === this.data.length) compressionError()
    let value = this.data[this.offset++] & mask
    if (value < mask) return value
    for (let shift = 0; shift < 32; shift += 7) {
      if (this.offset === this.data.length) compressionError()
      const byte = this.data[this.offset++]
      value += (byte & 127) * 2 ** shift
      if (value > 0xffffffff) compressionError()
      if (!(byte & 128)) return value
    }
    compressionError()
  }

  string() {
    const encoded = this.data[this.offset] & 128
    const size = this.integer(7)
    const start = this.offset
    this.offset += size
    if (this.offset > this.data.length) compressionError()
    if (encoded) return decompress(this.data.subarray(start, this.offset))
    return this.data.toString('latin1', start, this.offset)
  }
}

class HeaderTable {
  #entries = []
  #size = 0
  limit = 4096

  get(index) {
    const field = index <= fields.length ? fields[index - 1] : this.#entries[index - fields.length - 1]
    if (!field) compressionError()
    return field
  }

  find(name, value) {
    let match = 0
    for (let i = 1; i <= fields.length + this.#entries.length; i++) {
      const field = this.get(i)
      if (field[0] !== name) continue
      if (field[1] === value) return { index: i, exact: true }
      if (!match) match = i
    }
    return { index: match, exact: false }
  }

  #evict(needed) {
    while (this.#entries.length && this.#size + needed > this.limit) {
      const [name, value] = this.#entries.pop()
      this.#size -= name.length + value.length + 32
    }
  }

  resize(limit) {
    this.limit = limit
    this.#evict(0)
  }

  insert(name, value) {
    const size = name.length + value.length + 32
    this.#evict(size)
    if (size > this.limit) return
    this.#entries.unshift([name, value])
    this.#size += size
  }
}

function pairs(headers) {
  const entries = Array.isArray(headers) ? headers : Object.entries(headers)
  const result = []
  for (const [name, values] of entries) {
    for (const value of Array.isArray(values) ? values : [values]) {
      const text = String(value)
      if (typeof name !== 'string' || /[^\x00-\xff]/.test(name) || /[^\x00-\xff]/.test(text)) {
        throw Object.assign(new TypeError('Expected a byte string for HTTP/2 headers'), { code: 'ERR_HTTP2_INVALID_HEADER_VALUE' })
      }
      result.push([name, text])
    }
  }
  return result
}

export class HeaderCodec {
  #encoder = new HeaderTable()
  #decoder = new HeaderTable()
  #pendingSize
  #decoderLimit = 4096
  #requiredSize
  #huffman

  constructor({ huffman = true } = {}) {
    this.#huffman = huffman
  }

  setEncoderTableSize(size) {
    uint(size, 0xffffffff)
    if (this.#encoder.limit === size) return
    // RFC 7541 §4.2：两次头块之间多次调整时，先通知最小值，再通知最终值。
    this.#pendingSize = Math.min(this.#pendingSize ?? size, size)
    this.#encoder.resize(size)
  }

  setDecoderTableSize(size) {
    this.#decoderLimit = uint(size, 0xffffffff)
    if (this.#decoder.limit > size) this.#requiredSize = Math.min(this.#requiredSize ?? size, size)
  }

  encode(headers, sensitive = []) {
    const entries = pairs(headers)
    const hidden = new Set(['authorization', 'cookie', ...sensitive])
    const parts = []
    if (this.#pendingSize !== undefined) {
      parts.push(integer(this.#pendingSize, 5, 32))
      if (this.#pendingSize !== this.#encoder.limit) parts.push(integer(this.#encoder.limit, 5, 32))
      this.#pendingSize = undefined
    }
    for (const [name, value] of entries) {
      const never = hidden.has(name)
      const { index, exact } = this.#encoder.find(name, never ? undefined : value)
      if (exact) {
        parts.push(integer(index, 7, 128))
        continue
      }
      const add = !never && name.length + value.length + 32 <= this.#encoder.limit
      parts.push(integer(index, add ? 6 : 4, add ? 64 : never ? 16 : 0))
      if (!index) literal(parts, name, this.#huffman)
      literal(parts, value, this.#huffman)
      if (add) this.#encoder.insert(name, value)
    }
    return Buffer.concat(parts)
  }

  decode(block) {
    const input = new Reader(block)
    const headers = []
    const sensitive = []
    Object.defineProperty(headers, 'sensitive', { value: sensitive })
    let updates = 0
    while (input.offset < input.data.length) {
      const byte = input.data[input.offset]
      if ((byte & 0xe0) === 32) {
        const size = input.integer(5)
        if (headers.length || ++updates > 2 || size > this.#decoderLimit ||
            (this.#requiredSize !== undefined && size > this.#requiredSize)) compressionError()
        this.#decoder.resize(size)
        this.#requiredSize = undefined
        continue
      }
      if (this.#requiredSize !== undefined) compressionError()
      if (byte & 128) {
        const [name, value] = this.#decoder.get(input.integer(7))
        headers.push([name, value])
        continue
      }
      const add = byte & 64
      const index = input.integer(add ? 6 : 4)
      const name = index ? this.#decoder.get(index)[0] : input.string()
      const value = input.string()
      if (add) this.#decoder.insert(name, value)
      else if (byte & 16) sensitive.push(name)
      headers.push([name, value])
    }
    if (this.#requiredSize !== undefined) compressionError()
    return headers
  }
}
