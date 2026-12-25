import { invalidArgumentType } from './platform-operations'

const states = new WeakMap()

function StringDecoder(encoding) {
  'use strict'
  if (encoding == null || encoding === '') encoding = 'utf8'
  if (encoding instanceof String) encoding = String(encoding)
  if (!Buffer.isEncoding(encoding)) {
    throw Object.assign(new TypeError('Unknown encoding: ' + String(encoding)), { code: 'ERR_UNKNOWN_ENCODING' })
  }
  const key = encoding.toLowerCase().replace('-', '')
  this.encoding = key === 'ucs2' ? 'utf16le' : key === 'binary' ? 'latin1' : key
  states.set(this, { encoding: this.encoding, bytes: Buffer.alloc(4), used: 0, total: 0 })
}

function stateOf(receiver) {
  const state = states.get(receiver)
  if (!state) {
    throw Object.assign(new TypeError('Value of "this" must be of type StringDecoder'), { code: 'ERR_INVALID_THIS' })
  }
  return state
}

function flush(state) {
  const used = state.used
  state.used = state.total = 0
  return state.bytes.toString(state.encoding, 0, used)
}

// 仅暂存末尾未完成的一组。UTF-8 先按首字节确定组长，非法序列交给 Buffer 按完整片段解码。
function remainder(state, data) {
  const length = data.length
  if (state.encoding === 'utf8') {
    let i = length - 1
    while (i >= 0 && i >= length - 3 && (data[i] & 0xc0) === 0x80) i--
    const lead = data[i]
    const width = lead >= 0xc0 && lead <= 0xf7 ? lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4 : 0
    if (width > length - i) {
      state.total = width
      return length - i
    }
  } else if (state.encoding === 'utf16le') {
    if (length % 2) {
      state.total = 2
      return 1
    }
    if ((data[length - 1] & 0xfc) === 0xd8) {
      state.total = 4
      return 2
    }
  } else if ((state.encoding === 'base64' || state.encoding === 'base64url') && length % 3) {
    state.total = 3
    return length % 3
  }
  return 0
}

StringDecoder.prototype.write = function write(buf) {
  if (typeof buf === 'string') return buf
  if (!ArrayBuffer.isView(buf)) invalidArgumentType('buf', 'an instance of Buffer, TypedArray, or DataView', buf)
  const state = stateOf(this)
  if (!buf.byteLength) return ''
  let data = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  let prefix = ''
  if (state.used) {
    let taken = 0
    while (taken < data.length && state.used < state.total) {
      if (state.encoding === 'utf8' && (data[taken] & 0xc0) !== 0x80) break
      state.bytes[state.used++] = data[taken++]
    }
    if (taken === data.length && state.used < state.total) return ''
    prefix = flush(state)
    if (taken === data.length) return prefix
    data = data.subarray(taken)
  }
  state.used = remainder(state, data)
  const end = data.length - state.used
  if (state.used) state.bytes.set(data.subarray(end))
  return prefix + data.toString(state.encoding, 0, end)
}

StringDecoder.prototype.text = function text(buf, offset) {
  const state = stateOf(this)
  state.used = state.total = 0
  return this.write(buf.slice(offset))
}

StringDecoder.prototype.end = function end(buf) {
  const result = buf === undefined ? '' : this.write(buf)
  const state = stateOf(this)
  return state.used ? result + flush(state) : result
}

for (const [name, read] of Object.entries({
  lastChar: state => state.bytes.subarray(),
  lastNeed: state => state.total - state.used,
  lastTotal: state => state.total,
})) {
  Object.defineProperty(StringDecoder.prototype, name, {
    enumerable: true,
    configurable: true,
    get() {
      return read(stateOf(this))
    },
  })
}

export const stringDecoder = { StringDecoder }
