import { invalidArgumentType } from './platform-operations'
import { checkInteger, outOfRange } from './buffer-numbers'

const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get
const tag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get

// 直接读取 TypedArray 内部类型，跨执行环境时仍能区分 DataView、Uint8Array 和其他视图。
export function typedArrayName(value) {
  if (ArrayBuffer.isView(value)) return tag.call(value)
}

function checkBytes(value, name) {
  if (typedArrayName(value) !== 'Uint8Array') {
    invalidArgumentType(name, 'an instance of Buffer or Uint8Array', value)
  }
}

function compare(left, right, leftStart, leftEnd, rightStart, rightEnd) {
  const first = Math.max(0, leftEnd - leftStart)
  const second = Math.max(0, rightEnd - rightStart)
  const length = Math.min(first, second)
  for (let i = 0; i < length; i++) {
    const a = left[leftStart + i]
    const b = right[rightStart + i]
    if (a !== b) return a < b ? -1 : 1
  }
  return Math.sign(first - second)
}

// copy 的下标沿用旧接口的数字转换，compare 的范围则要求整数。
function copyIndex(value) {
  if (Number.isInteger(value)) return value
  const number = Math.floor(value)
  return Number.isSafeInteger(number) ? number : 0
}

function copy(target, targetStart, sourceStart, sourceEnd) {
  if (!ArrayBuffer.isView(this)) invalidArgumentType('source', 'an instance of Buffer or Uint8Array', this)
  if (!ArrayBuffer.isView(target)) invalidArgumentType('target', 'an instance of Buffer or Uint8Array', target)
  const to = copyIndex(targetStart)
  if (to < 0) outOfRange('targetStart', '>= 0', to)
  const from = copyIndex(sourceStart)
  if (from < 0 || from > this.byteLength) outOfRange('sourceStart', '>= 0 && <= ' + this.byteLength, from)
  const end = sourceEnd === undefined ? this.byteLength : copyIndex(sourceEnd)
  if (end < 0) outOfRange('sourceEnd', '>= 0', end)
  const size = Math.min(target.byteLength - to, Math.min(end, this.byteLength) - from)
  if (size <= 0) return 0
  const source = new Uint8Array(this.buffer, this.byteOffset + from, size)
  new Uint8Array(target.buffer, target.byteOffset + to, size).set(source)
  return size
}

// 按字节或 UTF-16 单元匹配。保留已匹配前缀的回退位置，长而重复的模式也只需线性扫描。
function find(data, pattern, offset, end, width, reverse) {
  const size = Math.floor(pattern.length / width)
  if (!size || size * width > end || (reverse && offset < 0)) return -1
  const start = reverse ? 0 : Math.max(0, offset - offset % width)
  if (reverse) end = Math.min(end, offset + size * width)
  if (start + size * width > end) return -1
  if (size === 1 && width === 1) {
    const part = new Uint8Array(data.buffer, data.byteOffset, end)
    return reverse ? part.lastIndexOf(pattern[0]) : part.indexOf(pattern[0], start)
  }
  const unit = width === 1 ? (arr, i) => arr[i] : (arr, i) => (arr[i] << 8) | arr[i + 1]
  const fallback = new Uint32Array(size)
  function extend(matched, value) {
    while (matched && unit(pattern, matched * width) !== value) matched = fallback[matched - 1]
    return matched + Number(unit(pattern, matched * width) === value)
  }
  for (let i = 1; i < size; i++) fallback[i] = extend(fallback[i - 1], unit(pattern, i * width))
  let found = -1
  let matched = 0
  for (let i = start; i + width <= end; i += width) {
    matched = extend(matched, unit(data, i))
    if (matched === size) {
      found = i + width - size * width
      if (!reverse) break
      matched = fallback[matched - 1]
    }
  }
  return found
}

export function installByteRanges(Buffer, maximum, unknownEncoding) {
  const prototype = Buffer.prototype
  prototype.copy = copy
  Buffer.concat = (list, length) => {
    if (!Array.isArray(list)) invalidArgumentType('list', 'an instance of Array', list)
    if (list.length === 0) return Buffer.alloc(0)
    if (length !== undefined) checkInteger(length, 'length', 0, maximum)
    let total = 0
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      checkBytes(item, 'list[' + i + ']')
      total += byteLength.call(item)
    }
    const result = Buffer.allocUnsafe(length ?? total)
    let written = 0
    for (let i = 0; i < list.length && written < result.length; i++) {
      const item = list[i]
      const size = Math.min(byteLength.call(item), result.length - written)
      if (!size) continue
      result.set(new Uint8Array(item.buffer, item.byteOffset, size), written)
      written += size
    }
    if (written < result.length) result.fill(0, written)
    return result
  }
  Buffer.compare = (left, right) => {
    checkBytes(left, 'buf1')
    checkBytes(right, 'buf2')
    return compare(left, right, 0, left.length, 0, right.length)
  }
  prototype.compare = function (target, targetStart, targetEnd, sourceStart, sourceEnd) {
    checkBytes(target, 'target')
    if (targetStart !== undefined) checkInteger(targetStart, 'targetStart', 0, Number.MAX_SAFE_INTEGER)
    if (targetEnd !== undefined) checkInteger(targetEnd, 'targetEnd', 0, target.length)
    if (sourceStart !== undefined) checkInteger(sourceStart, 'sourceStart', 0, Number.MAX_SAFE_INTEGER)
    if (sourceEnd !== undefined) checkInteger(sourceEnd, 'sourceEnd', 0, this.length)
    return compare(this, target, sourceStart ?? 0, sourceEnd ?? this.length, targetStart ?? 0, targetEnd ?? target.length)
  }
  prototype.equals = function (other) {
    checkBytes(other, 'otherBuffer')
    return this.length === other.length && compare(this, other, 0, this.length, 0, other.length) === 0
  }
  function search(data, value, offset, end, encoding, reverse) {
    if (!ArrayBuffer.isView(data)) invalidArgumentType('buffer', 'an instance of Buffer, TypedArray, or DataView', data)
    if (typeof end === 'string') {
      encoding = end
      end = undefined
    }
    if (typeof offset === 'string') {
      encoding = offset
      offset = undefined
    }
    const text = typeof value === 'string'
    const wide = typeof value !== 'number' && typeof encoding === 'string' && /^(ucs-?2|utf-?16le)$/i.test(encoding)
    // UTF-16 字符串按完整码元计算负偏移。字节模式以原始长度为基准，仅将搜索终点对齐到码元。
    const length = wide && text ? data.byteLength - data.byteLength % 2 : data.byteLength
    end = end === undefined ? length : Math.max(0, Math.min(length, Math.trunc(end) || 0))
    if (wide) end -= end % 2
    offset = Math.trunc(offset)
    if (Number.isNaN(offset)) offset = reverse ? length : 0
    else offset = Math.max(-0x80000000, Math.min(0x7fffffff, offset))
    if (offset < 0) offset += length
    if (typeof value === 'number') return find(data, [value & 255], offset, end, 1, reverse)
    if (text) {
      if (encoding !== undefined && !Buffer.isEncoding(encoding)) unknownEncoding(encoding)
      value = Buffer.from(value, encoding)
    } else if (typedArrayName(value) !== 'Uint8Array') {
      invalidArgumentType('value', 'one of type number or string or an instance of Buffer or Uint8Array', value)
    }
    if (!value.length) return Math.max(0, Math.min(offset, end))
    if (value.length > end || (!reverse && offset + value.length > end)) return -1
    if (wide && text && !reverse && offset > 0 && offset % 2) offset++
    return find(data, value, reverse ? Math.min(offset, end) : Math.max(0, offset), end, wide ? 2 : 1, reverse)
  }
  for (const name of ['indexOf', 'lastIndexOf', 'includes']) {
    const fn = function (value, offset, end, encoding) {
      const position = search(this, value, offset, end, encoding, name === 'lastIndexOf')
      return name === 'includes' ? position !== -1 : position
    }
    Object.defineProperty(fn, 'name', { value: name })
    prototype[name] = fn
  }
}
