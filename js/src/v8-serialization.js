import { isShared } from './worker-memory'

// Node.js 24 的 V8 wire format 15。对象编号按首次写入顺序分配，引用可以指向尚在构造中的容器。
const version = 15
const viewNames = [
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'DataView', 'Buffer', 'BigInt64Array', 'BigUint64Array', 'Float16Array',
]
const viewTags = 'bBCwWdDfF?BqQh'
const flags = { g: 1, i: 2, m: 4, y: 8, u: 16, s: 32, d: 128, v: 256 }
const errors = { E: EvalError, R: RangeError, F: ReferenceError, S: SyntaxError, T: TypeError, U: URIError }

function invalid(message) {
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' })
}

function corrupt() {
  throw new Error('Unable to deserialize cloned data.')
}

function bytes(value, name) {
  if (!ArrayBuffer.isView(value)) invalid(name + ' must be a TypedArray or a DataView')
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function viewIndex(value) {
  if (Buffer.isBuffer(value)) return 10
  return viewNames.indexOf(Object.prototype.toString.call(value).slice(8, -1))
}

function makeView(index, buffer, offset, length) {
  const Type = globalThis[viewNames[index]]
  if (!Type || offset + length > buffer.byteLength) corrupt()
  const unit = Type.BYTES_PER_ELEMENT ?? 1
  if (length % unit) corrupt()
  if (index === 10) return Buffer.from(buffer, offset, length)
  if (offset % unit) {
    buffer = buffer.slice(offset, offset + length)
    offset = 0
  }
  return new Type(buffer, offset, length / unit)
}

function indexKey(key) {
  const number = Number(key)
  return Number.isInteger(number) && number >= 0 && number < 0xffffffff && String(number) === key
}

class Serializer {
  #data = Buffer.alloc(64)
  #offset = 0
  #objects = new Map()
  #transfers = new Map()
  #hostViews = false

  #reserve(size) {
    const start = this.#offset
    const end = start + size
    if (end > this.#data.length) {
      const next = Buffer.alloc(Math.max(end, this.#data.length * 2))
      next.set(this.#data)
      this.#data = next
    }
    this.#offset = end
    return start
  }

  #byte(value) {
    const offset = this.#reserve(1)
    this.#data[offset] = value
  }

  #tag(name) {
    this.#byte(name.charCodeAt(0))
  }

  writeHeader() {
    this.#byte(255)
    this.writeUint32(version)
  }

  releaseBuffer() {
    const result = Buffer.from(this.#data.subarray(0, this.#offset))
    this.#offset = 0
    return result
  }

  writeUint32(value = 0) {
    value >>>= 0
    while (value >= 128) {
      this.#byte(128 | (value & 127))
      value >>>= 7
    }
    this.#byte(value)
  }

  writeUint64(high = 0, low = 0) {
    let value = BigInt(high >>> 0) << 32n | BigInt(low >>> 0)
    while (value >= 128n) {
      this.#byte(128 | Number(value & 127n))
      value >>= 7n
    }
    this.#byte(Number(value))
  }

  writeDouble(value = NaN) {
    // 转换可能抛错或重入写入操作，成功后才能为本次数值占用空间。
    const number = +value
    const start = this.#reserve(8)
    new DataView(this.#data.buffer, this.#data.byteOffset).setFloat64(start, number, true)
  }

  writeRawBytes(source = undefined) {
    const data = bytes(source, 'source')
    const start = this.#reserve(data.length)
    this.#data.set(data, start)
  }

  transferArrayBuffer(id = 0, value) {
    id >>>= 0
    if (!(value instanceof ArrayBuffer)) invalid('arrayBuffer must be an ArrayBuffer')
    this.#transfers.set(value, id)
  }

  _setTreatArrayBufferViewsAsHostObjects(enabled = false) {
    this.#hostViews = !!enabled
  }

  #string(value) {
    const wide = /[^\x00-\xff]/.test(value)
    const data = Buffer.from(value, wide ? 'utf16le' : 'latin1')
    if (wide) {
      // 双字节字符串的首个码元按两字节对齐，长度自身是变长整数。
      let start = this.#offset + 2
      for (let size = data.length; size >= 128; size >>>= 7) start++
      if (start & 1) this.#byte(0)
    }
    this.#tag(wide ? 'c' : '"')
    this.writeUint32(data.length)
    this.writeRawBytes(data)
  }

  #bigint(value) {
    const negative = value < 0n
    let magnitude = negative ? -value : value
    const width = magnitude ? Math.ceil(magnitude.toString(16).length / 16) * 8 : 0
    this.writeUint32(width * 2 + Number(negative))
    for (let i = 0; i < width; i++) {
      this.#byte(Number(magnitude & 255n))
      magnitude >>= 8n
    }
  }

  #properties(object, keys) {
    let count = 0
    for (const key of keys) {
      if (!Object.prototype.propertyIsEnumerable.call(object, key)) continue
      this.#value(indexKey(key) ? Number(key) : key)
      this.#value(object[key])
      count++
    }
    return count
  }

  #array(array) {
    const keys = Object.keys(array)
    const length = array.length
    const dense = keys.length >= length && (!length || keys[length - 1] === String(length - 1))
    this.#tag(dense ? 'A' : 'a')
    this.writeUint32(length)
    if (dense) {
      for (let i = 0; i < length; i++) {
        if (Object.hasOwn(array, i)) this.#value(array[i])
        else this.#tag('-')
      }
    }
    const count = this.#properties(array, dense ? keys.slice(length) : keys)
    this.#tag(dense ? '$' : '@')
    this.writeUint32(count)
    this.writeUint32(length)
  }

  #error(error) {
    this.#tag('r')
    for (const [tag, Type] of Object.entries(errors)) {
      if (error.name === Type.name) this.#tag(tag)
    }
    if (Object.hasOwn(error, 'message')) {
      this.#tag('m')
      this.#string(String(error.message))
    }
    if (typeof error.stack === 'string') {
      this.#tag('s')
      this.#string(error.stack)
    }
    if (Object.hasOwn(error, 'cause')) {
      this.#tag('c')
      this.#value(error.cause)
    }
    this.#tag('.')
  }

  #value(value) {
    if (value === null) return this.#tag('0')
    switch (typeof value) {
      case 'undefined': return this.#tag('_')
      case 'boolean': return this.#tag(value ? 'T' : 'F')
      case 'string': return this.#string(value)
      case 'bigint':
        this.#tag('Z')
        return this.#bigint(value)
      case 'number':
        if ((value | 0) === value && !Object.is(value, -0)) {
          this.#tag('I')
          return this.writeUint32((value << 1) ^ (value >> 31))
        }
        this.#tag('N')
        return this.writeDouble(value)
      case 'symbol':
      case 'function':
        throw this._getDataCloneError(String(value) + ' could not be cloned.')
    }
    if (this.#objects.has(value)) {
      this.#tag('^')
      return this.writeUint32(this.#objects.get(value))
    }
    // V8 原始视图先写底层 ArrayBuffer，Node 默认视图只写有效区间。
    const view = ArrayBuffer.isView(value)
    if (view && !this.#hostViews) this.#value(value.buffer)
    this.#objects.set(value, this.#objects.size)
    if (view) {
      if (this.#hostViews) {
        const write = this._writeHostObject
        if (!write) throw new Error(Object.prototype.toString.call(value) + ' could not be cloned.')
        this.#tag('\\')
        return Reflect.apply(write, this, [value])
      }
      const index = viewIndex(value)
      if (index < 0) throw this._getDataCloneError('Unsupported view')
      this.#tag('V')
      this.#tag(viewTags[index])
      this.writeUint32(value.byteOffset)
      this.writeUint32(value.byteLength)
      this.writeUint32(0)
    } else if (isShared(value)) {
      // 共享引用只写入调用方分配的编号，不把缓冲区内容复制进数据包。
      const identify = this._getSharedArrayBufferId
      if (!identify) throw new Error('#<SharedArrayBuffer> could not be cloned.')
      const id = Reflect.apply(identify, this, [value])
      this.#tag('u')
      this.writeUint32(id)
    } else if (value instanceof ArrayBuffer) {
      if (this.#transfers.has(value)) {
        this.#tag('t')
        return this.writeUint32(this.#transfers.get(value))
      }
      if (value.resizable || value.detached) throw this._getDataCloneError('Unsupported ArrayBuffer')
      this.#tag('B')
      this.writeUint32(value.byteLength)
      this.writeRawBytes(new Uint8Array(value))
    } else if (Array.isArray(value)) {
      this.#array(value)
    } else if (value instanceof Map || value instanceof Set) {
      const map = value instanceof Map
      const entries = Array.from(value)
      this.#tag(map ? ';' : "'")
      for (const item of entries) {
        if (map) {
          this.#value(item[0])
          this.#value(item[1])
        } else this.#value(item)
      }
      this.#tag(map ? ':' : ',')
      this.writeUint32(entries.length * (map ? 2 : 1))
    } else if (value instanceof Date) {
      this.#tag('D')
      this.writeDouble(value.getTime())
    } else if (value instanceof RegExp) {
      this.#tag('R')
      this.#string(value.source)
      this.writeUint32([...value.flags].reduce((bits, key) => bits | flags[key], 0))
    } else if (value instanceof Error) {
      this.#error(value)
    } else if (value instanceof Boolean) {
      this.#tag(value.valueOf() ? 'y' : 'x')
    } else if (value instanceof Number) {
      this.#tag('n')
      this.writeDouble(value.valueOf())
    } else if (value instanceof BigInt) {
      this.#tag('z')
      this.#bigint(value.valueOf())
    } else if (value instanceof String) {
      this.#tag('s')
      this.#string(value.valueOf())
    } else if (Object.prototype.toString.call(value) === '[object Object]') {
      this.#tag('o')
      const count = this.#properties(value, Object.keys(value))
      this.#tag('{')
      this.writeUint32(count)
    } else {
      throw this._getDataCloneError(Object.prototype.toString.call(value) + ' could not be cloned.')
    }
  }

  writeValue(value = undefined) {
    this.#value(value)
    return true
  }
}

class DefaultSerializer extends Serializer {
  constructor() {
    super()
    this._setTreatArrayBufferViewsAsHostObjects(true)
  }

  _writeHostObject(value) {
    const index = viewIndex(value)
    if (index < 0) throw this._getDataCloneError('Unsupported view')
    this.writeUint32(index)
    this.writeUint32(value.byteLength)
    this.writeRawBytes(value)
  }
}

class Deserializer {
  #data
  #offset = 0
  #version = 0
  #objects = []
  #transfers = new Map()

  constructor(buffer) {
    this.buffer = buffer
    this.#data = bytes(buffer, 'buffer')
  }

  #varint(bits, method) {
    let value = 0n
    for (let shift = 0; shift < bits; shift += 7) {
      if (this.#offset >= this.#data.length) break
      const byte = this.#data[this.#offset++]
      value |= BigInt(byte & 127) << BigInt(shift)
      if (byte < 128 && value < (1n << BigInt(bits))) return value
    }
    throw new Error(method + '() failed')
  }

  readUint32() {
    return Number(this.#varint(32, 'ReadUint32'))
  }

  readUint64() {
    const value = this.#varint(64, 'ReadUint64')
    return [Number(value >> 32n), Number(value & 0xffffffffn)]
  }

  readDouble() {
    if (this.#offset + 8 > this.#data.length) throw new Error('ReadDouble() failed')
    const value = new DataView(this.#data.buffer, this.#data.byteOffset + this.#offset, 8).getFloat64(0, true)
    this.#offset += 8
    return value
  }

  _readRawBytes(length = 0) {
    const offset = this.#offset
    length >>>= 0
    if (offset + length > this.#data.length) throw new Error('ReadRawBytes() failed')
    this.#offset += length
    return offset
  }

  readRawBytes(length) {
    const offset = this._readRawBytes(length)
    return this.#data.subarray(offset, this.#offset)
  }

  transferArrayBuffer(id = 0, value) {
    id >>>= 0
    if (!(value instanceof ArrayBuffer) && !isShared(value)) invalid('arrayBuffer must be an ArrayBuffer or SharedArrayBuffer')
    this.#transfers.set(id, value)
  }

  getWireFormatVersion() {
    return this.#version
  }

  readHeader() {
    if (this.#data[this.#offset++] === 255) {
      const requested = this.#data[this.#offset++]
      if (requested >= 13 && requested <= version) {
        this.#version = requested
        return true
      }
    }
    throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.')
  }

  #peek() {
    while (this.#data[this.#offset] === 0) this.#offset++
    if (this.#offset >= this.#data.length) corrupt()
    return String.fromCharCode(this.#data[this.#offset])
  }

  #tag() {
    const tag = this.#peek()
    this.#offset++
    return tag
  }

  #remember(value) {
    this.#objects.push(value)
    return value
  }

  #bigint() {
    const info = this.readUint32()
    const data = this.readRawBytes(info >>> 1)
    let value = 0n
    for (let i = data.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[i])
    return info & 1 ? -value : value
  }

  #string(tag = this.#tag()) {
    const encoding = tag === '"' ? 'latin1' : tag === 'c' ? 'utf16le' : tag === 'S' ? 'utf8' : null
    if (!encoding) corrupt()
    const length = this.readUint32()
    if (tag === 'c' && length % 2) corrupt()
    return this.readRawBytes(length).toString(encoding)
  }

  #properties(object, end) {
    let count = 0
    while (this.#peek() !== end) {
      const key = this.#value()
      if ((typeof key !== 'string' && typeof key !== 'number') || Object.hasOwn(object, key)) corrupt()
      // 与原生解码器一致，__proto__ 是普通自有属性，不经原型上的 setter。
      Object.defineProperty(object, key, {
        value: this.#value(), enumerable: true, configurable: true, writable: true,
      })
      count++
    }
    this.#offset++
    if (this.readUint32() !== count) corrupt()
    return object
  }

  #array(dense) {
    const length = this.readUint32()
    if (dense && length > this.#data.length - this.#offset) corrupt()
    const array = this.#remember(new Array(length))
    if (dense) {
      for (let i = 0; i < length; i++) {
        if (this.#peek() === '-') this.#offset++
        else array[i] = this.#value()
      }
    }
    this.#properties(array, dense ? '$' : '@')
    if (this.readUint32() !== length || array.length !== length) corrupt()
    return array
  }

  #collection(map) {
    const object = this.#remember(map ? new Map() : new Set())
    const end = map ? ':' : ','
    let count = 0
    while (this.#peek() !== end) {
      const key = this.#value()
      if (map) object.set(key, this.#value())
      else object.add(key)
      count += map ? 2 : 1
    }
    this.#offset++
    if (this.readUint32() !== count) corrupt()
    return object
  }

  #error() {
    const Type = errors[this.#peek()] ?? Error
    if (Type !== Error) this.#offset++
    const error = this.#remember(new Type())
    delete error.stack
    while (this.#peek() !== '.') {
      const key = { m: 'message', s: 'stack', c: 'cause' }[this.#tag()]
      if (!key) corrupt()
      Object.defineProperty(error, key, {
        value: key === 'cause' ? this.#value() : this.#string(), configurable: true, writable: true,
      })
    }
    this.#offset++
    return error
  }

  #buffer(tag) {
    const id = this.readUint32()
    let value
    if (tag === '^') {
      if (!Object.hasOwn(this.#objects, id)) corrupt()
      value = this.#objects[id]
    } else if (tag === 't') {
      if (!this.#transfers.has(id)) corrupt()
      value = this.#remember(this.#transfers.get(id))
    } else {
      const data = this.readRawBytes(id)
      value = this.#remember(new Uint8Array(data).buffer)
    }
    if (this.#data[this.#offset] !== 86 || (!(value instanceof ArrayBuffer) && !isShared(value))) return value
    this.#offset++
    const index = viewTags.indexOf(this.#tag())
    const offset = this.readUint32()
    const length = this.readUint32()
    if (this.#version >= 14 && this.readUint32() !== 0) corrupt()
    return this.#remember(makeView(index, value, offset, length))
  }

  #regexp() {
    const source = this.#string()
    const mask = this.readUint32()
    if (mask & ~0x1bf) corrupt()
    return this.#remember(new RegExp(source, Object.keys(flags).filter(key => flags[key] & mask).join('')))
  }

  #value() {
    const tag = this.#tag()
    switch (tag) {
      case '_': return undefined
      case '0': return null
      case 'T': return true
      case 'F': return false
      case 'I': {
        const signed = this.readUint32()
        return (signed >>> 1) ^ -(signed & 1)
      }
      case 'U': return this.readUint32()
      case 'N': return this.readDouble()
      case 'Z': return this.#bigint()
      case '"': case 'c': case 'S': return this.#string(tag)
      case 'o': return this.#properties(this.#remember({}), '{')
      case 'A': case 'a': return this.#array(tag === 'A')
      case ';': case "'": return this.#collection(tag === ';')
      case 'D': return this.#remember(new Date(this.readDouble()))
      case 'R': return this.#regexp()
      case 'r': return this.#error()
      case 'x': case 'y': return this.#remember(Object(tag === 'y'))
      case 's': return this.#remember(Object(this.#string()))
      case 'n': return this.#remember(Object(this.readDouble()))
      case 'z': return this.#remember(Object(this.#bigint()))
      case 'B': case 't': case '^': return this.#buffer(tag)
      case '\\': {
        const read = this._readHostObject
        if (!read) corrupt()
        // 与写入端保持相同编号。回调内再次 readValue 时应从下一个对象编号开始。
        const id = this.#objects.length++
        const value = Reflect.apply(read, this, [])
        this.#objects[id] = value
        return value
      }
      default: corrupt()
    }
  }

  readValue() {
    try {
      return this.#value()
    } catch (error) {
      if (/^Read(?:Uint32|Double|RawBytes)\(\) failed$/.test(error.message)) corrupt()
      throw error
    }
  }
}

class DefaultDeserializer extends Deserializer {
  _readHostObject() {
    const type = this.readUint32()
    const data = this.readRawBytes(this.readUint32())
    return makeView(type, data.buffer, data.byteOffset, data.byteLength)
  }
}

Serializer.prototype._getDataCloneError = Error
for (const prototype of [Serializer.prototype, Deserializer.prototype]) {
  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (key !== 'constructor') Object.defineProperty(prototype, key, { enumerable: true })
  }
}

function serialize(value) {
  const writer = new DefaultSerializer()
  writer.writeHeader()
  writer.writeValue(value)
  return writer.releaseBuffer()
}

function deserialize(buffer) {
  const reader = new DefaultDeserializer(buffer)
  reader.readHeader()
  return reader.readValue()
}

export const v8 = { Serializer, Deserializer, DefaultSerializer, DefaultDeserializer, serialize, deserialize }
