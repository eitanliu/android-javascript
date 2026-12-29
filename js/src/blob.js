import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'

const fileBacked = new WeakSet()
const duplicate = Symbol('duplicate')

// 只格式化元数据。即便是文件支持的 Blob，也不触发底层文件读取。
function inspectBlob(type, values, options) {
  const depth = options.depth == null ? null : options.depth - 1
  return type + ' ' + inspect(values, { ...options, depth })
}

export function copyBlob(blob) {
  return new MemoryBlob(blob, duplicate)
}

export function isFileBlob(value) {
  return fileBacked.has(value)
}

function invalid(message) {
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 切片只改变读取区间。打开和读取都经过所属会话的文件系统，不能通过 Blob 绕过目录授权。
class FilePart {
  constructor(io, file, stat, start = 0, length = Number(stat.size)) {
    this.io = io
    this.file = file
    this.stat = stat
    this.start = start
    this.length = length
  }

  subarray(start, end) {
    return new FilePart(this.io, this.file, this.stat, this.start + start, end - start)
  }

  async *chunks() {
    let handle
    try {
      handle = await this.io.open(this.file, 'r')
      let offset = 0
      do {
        const current = await handle.stat({ bigint: true })
        if (!current.isFile() || current.size !== this.stat.size || current.mtimeNs !== this.stat.mtimeNs ||
            current.dev !== this.stat.dev || current.ino !== this.stat.ino) {
          throw new Error('File changed')
        }
        if (!this.length) break
        const data = new Uint8Array(Math.min(64 * 1024, this.length - offset))
        const { bytesRead } = await handle.read(data, 0, data.length, this.start + offset)
        if (!bytesRead) throw new Error('Unexpected end of file')
        offset += bytesRead
        if (offset === this.length) {
          await handle.close()
          handle = null
        }
        yield data.subarray(0, bytesRead)
      } while (offset < this.length)
    } catch {
      throw new DOMException('The blob could not be read', 'NotReadableError')
    } finally {
      await handle?.close()
    }
  }
}

function index(value, size, name) {
  if (typeof value === 'symbol' || typeof value === 'bigint') {
    const type = typeof value === 'symbol' ? 'Symbol' : 'BigInt'
    invalid(name + ' is a ' + type + ' and cannot be converted to a number.')
  }
  // Web IDL 的整数 clamp 在恰好一半时取最近的偶数。
  const number = +value || 0
  const floor = Math.floor(number)
  const n = number - floor === 0.5 ? floor + Math.abs(floor % 2) : Math.round(number)
  return n < 0 ? Math.max(size + n, 0) : Math.min(n, size)
}

function partBytes(value, endings) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value).slice()
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
  return Buffer.from(endings === 'native' ? value.replace(/\r\n?/g, '\n') : value)
}

export let workerBlob
let fileInfo

export class MemoryBlob {
  #parts = []
  #size = 0
  #type

  // 仅复制内存片段。切片或复合 Blob 也可能含有宿主文件片段，不能把文件能力交给另一个会话。
  static {
    workerBlob = value => {
      if (fileBacked.has(value) || value.#parts.some(part => part instanceof FilePart)) {
        throw Object.assign(new TypeError('Invalid state: File-backed Blobs are not cloneable'), {
          code: 'ERR_INVALID_STATE',
        })
      }
      const bytes = new Uint8Array(value.#size)
      let offset = 0
      for (const part of value.#parts) {
        bytes.set(part, offset)
        offset += part.length
      }
      return { bytes, type: value.#type, file: fileInfo(value) }
    }
  }

  constructor(parts = [], options = {}) {
    if (options === duplicate) {
      this.#parts = parts.#parts
      this.#size = parts.#size
      this.#type = parts.#type
      return
    }
    if (parts instanceof FilePart) {
      this.#parts.push(parts)
      this.#size = parts.length
      this.#type = options.type
      fileBacked.add(this)
      return
    }
    if (!parts || !['object', 'function'].includes(typeof parts)) invalid('Value cannot be converted to sequence.')
    const iterate = parts[Symbol.iterator]
    if (typeof iterate !== 'function') invalid('Value cannot be converted to sequence.')
    // Web IDL 先转换来源序列，再读取选项。字节快照在选项转换完成后生成。
    const sources = Array.from({ [Symbol.iterator]: () => iterate.call(parts) }, (value, position) => {
      if (value instanceof MemoryBlob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value
      if (typeof value === 'symbol') invalid('Value[' + position + '] is a Symbol and cannot be converted to a string.')
      return String(value)
    })
    if (options != null && !['object', 'function'].includes(typeof options)) invalidArgumentType('options', 'a dictionary', options)
    const { endings: rawEndings = 'transparent', type = '' } = options ?? {}
    const endings = ''.concat(rawEndings)
    if (endings !== 'transparent' && endings !== 'native') {
      const message = "The property 'options.endings' is invalid. Received " + inspect(endings)
      throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    for (const item of sources) {
      if (item instanceof MemoryBlob) {
        for (const part of item.#parts) this.#parts.push(part)
        this.#size += item.#size
      } else {
        const data = partBytes(item, endings)
        if (data.length) this.#parts.push(data)
        this.#size += data.length
      }
    }
    const mime = `${type}`
    this.#type = /[^\x20-\x7e]/.test(mime) ? '' : mime.toLowerCase()
  }

  get type() {
    return this.#type
  }

  get size() {
    return this.#size
  }

  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[' + this.constructor.name + ']', 'special') ?? this
    return inspectBlob('Blob', { size: this.size, type: this.type }, options)
  }

  // 分片只在实例内部共享。跨越多个文件与内存片段时不提前合并或读取。
  slice(start = 0, end = this.size, type = '') {
    let first = index(start, this.#size, 'start')
    let last = index(end, this.#size, 'end')
    const result = new MemoryBlob([], { type })
    if (last <= first) return result
    result.#size = last - first
    for (const part of this.#parts) {
      if (first < part.length) result.#parts.push(part.subarray(first, Math.min(last, part.length)))
      last -= part.length
      if (last <= 0) break
      first = Math.max(0, first - part.length)
    }
    return result
  }

  async arrayBuffer() {
    return (await this.bytes()).buffer
  }

  async text() {
    return new TextDecoder().decode(await this.bytes())
  }

  async *#chunks(copy) {
    for (const part of this.#parts) {
      if (part instanceof FilePart) yield* part.chunks()
      else yield copy ? Uint8Array.from(part) : part
    }
  }

  async bytes() {
    const result = new Uint8Array(this.#size)
    let offset = 0
    for await (const chunk of this.#chunks(false)) {
      result.set(chunk, offset)
      offset += chunk.length
    }
    return result
  }

  stream() {
    const chunks = this.#chunks(true)
    let cancelled = false
    return new ReadableStream({
      type: 'bytes',
      async pull(controller) {
        const { value, done } = await chunks.next()
        if (cancelled) return
        if (done) {
          controller.close()
          controller.byobRequest?.respond(0)
        } else controller.enqueue(value)
      },
      async cancel() {
        cancelled = true
        await chunks.return()
      },
    })
  }

  textStream() {
    return this.stream().pipeThrough(new TextDecoderStream())
  }
}

export class MemoryFile extends MemoryBlob {
  #name
  #lastModified

  static {
    fileInfo = value => #name in value ? [value.#name, value.#lastModified] : null
  }

  constructor(parts, name, options = {}) {
    if (arguments.length < 2) {
      throw Object.assign(new TypeError('The "fileBits" and "fileName" arguments must be specified'), {
        code: 'ERR_MISSING_ARGS',
      })
    }
    super(parts, options)
    const modified = options?.lastModified
    const time = modified === undefined ? Date.now() : +modified
    this.#lastModified = Number.isNaN(time) ? 0 : time
    const label = `${name}`
    this.#name = label.toWellFormed?.() ?? new TextDecoder('utf8', { ignoreBOM: true }).decode(new TextEncoder().encode(label))
  }

  get name() {
    return this.#name
  }

  get lastModified() {
    return this.#lastModified
  }

  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[' + this.constructor.name + ']', 'special') ?? this
    return inspectBlob('File', {
      size: this.size, type: this.type, name: this.#name, lastModified: this.#lastModified,
    }, options)
  }
}

for (const Type of [MemoryBlob, MemoryFile]) {
  for (const key of Object.getOwnPropertyNames(Type.prototype)) {
    if (key !== 'constructor') Object.defineProperty(Type.prototype, key, { enumerable: true })
  }
}

export function installFileBlobs(fs, filename, memory = false) {
  fs.openAsBlob = function openAsBlob(file, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('Invalid options')
    const type = options.type || ''
    if (typeof type !== 'string') invalid('Invalid options.type')
    const path = filename(file)
    const create = stat => new MemoryBlob(new FilePart(fs.promises, path, stat), { type })
    if (memory) return Promise.resolve(create(fs.statSync(path, { bigint: true })))
    return fs.promises.stat(path, { bigint: true }).then(create)
  }
}
