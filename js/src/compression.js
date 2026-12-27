import { Transform } from '@jspm/core/nodelibs/stream'
import zlib from '@jspm/core/nodelibs/zlib'
import crc from 'crc-32'
import initBrotli, { compress as brotli, DecompressStream } from '../node_modules/brotli-wasm-custom-dictionary/pkg.web/brotli_wasm.js'
import { initialize as initZstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/module.js'
import { compress as zstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/simple/compress.js'
import { Decompress } from 'fzstd'
import { compressWithDictionary } from './iter/zstd-dictionary'
import { zstdDecoder } from './iter/zstd-frames'
import { alternateCall } from './host-sync'
import { bindTransform, compressionType } from './compression-types'
import { invalidArgumentType } from './platform-operations'

// 同一会话内并发的首次调用共享初始化，失败后允许新请求重试。
function lazyCodec(request, name, initialize) {
  let pending
  const load = async () => {
    const key = await request('codec', [name]).promise
    return android.consumeNamedDataAsArrayBuffer(key)
  }
  return {
    ready: false,
    ensure() {
      pending ??= initialize(load).then(() => {
        this.ready = true
      }, error => {
        pending = undefined
        throw error
      })
      return pending
    },
  }
}

function outputLimit(options) {
  const size = options.maxOutputLength
  if (size === undefined || Number.isNaN(size)) return Infinity
  if (typeof size !== 'number') throw Object.assign(new TypeError('Invalid maxOutputLength'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!(size >= 1 && size <= Number.MAX_SAFE_INTEGER)) {
    throw Object.assign(new RangeError('Invalid maxOutputLength'), { code: 'ERR_OUT_OF_RANGE' })
  }
  return size
}

function checkOutput(size, limit) {
  if (size > limit) {
    throw Object.assign(new RangeError('Output exceeds maxOutputLength'), { code: 'ERR_BUFFER_TOO_LARGE' })
  }
}

function rejectTrailing(options) {
  const value = options?.rejectGarbageAfterEnd
  if (value !== undefined && typeof value !== 'boolean') {
    throw Object.assign(new TypeError('Invalid rejectGarbageAfterEnd'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return value === true
}

function trailingData() {
  return Object.assign(new TypeError('Trailing junk found after the end of the compressed stream'), {
    code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
  })
}

function bytes(value) {
  if (typeof value === 'string' || value instanceof ArrayBuffer) return Buffer.from(value)
  if (!ArrayBuffer.isView(value)) {
    throw Object.assign(new TypeError('Expected string or binary input'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

const processSync = Symbol('processSync')
const codecLoaders = new WeakMap()

// 批量转换和单次调用共用同一会话的编解码器。查询支持范围及加载模块都不会读取 WASM。
export function codecLoader(operation) {
  return codecLoaders.get(operation)
}

// 一次性调用与流式入口共用编解码器，info 返回实际使用的实例和它消耗的字节数。
function installCodec(name, Engine, codec) {
  const Type = compressionType(name, Engine, zlib.constants)
  const key = name[0].toLowerCase() + name.slice(1)
  Object.defineProperty(Type, 'name', { value: name })
  zlib[name] = Type
  const factory = function (options) { return new Type(options) }
  Object.defineProperty(factory, 'name', { value: 'create' + name })
  zlib['create' + name] = factory
  zlib[key + 'Sync'] = (input, options) => {
    const data = bytes(input)
    const limit = outputLimit(options ?? {})
    const engine = new Type(options ?? {}, processSync)
    if (codec && !codec.ready && (name !== 'ZstdDecompress' || options?.dictionary?.byteLength)) {
      throw Object.assign(new Error(name + ' requires a supported initial call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    const buffer = engine._processChunk(data, engine._finishFlushFlag)
    checkOutput(buffer.length, limit)
    return options?.info ? { buffer, engine } : buffer
  }
  if (codec) {
    const sync = zlib[key + 'Sync']
    // Zstd 的普通解压路径不使用 WASM，迭代接口仅在存在字典时选取压缩侧的同一个加载器。
    if (name !== 'ZstdDecompress') codecLoaders.set(sync, codec)
    alternateCall(sync, async (input, options) => {
      if (name === 'ZstdDecompress' && options && typeof options === 'object') options = { ...options }
      if (!codec.ready && (name !== 'ZstdDecompress' || options?.dictionary?.byteLength)) await codec.ensure()
      return sync(input, options)
    })
  }
  zlib[key] = (input, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') {
      throw Object.assign(new TypeError('Missing compression callback'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    const data = input == null ? null : bytes(input)
    const limit = outputLimit(options ?? {})
    const engine = new Type(options ?? {})
    const parts = []
    let size = 0
    engine.on('data', chunk => {
      size += chunk.length
      try {
        checkOutput(size, limit)
        parts.push(chunk)
      } catch (error) {
        engine.destroy(error)
      }
    })
    engine.once('error', callback)
    engine.once('end', () => {
      if (engine.errored) return
      const buffer = Buffer.concat(parts, size)
      callback(null, options?.info ? { buffer, engine } : buffer)
    })
    engine.end(data)
  }
  Object.defineProperty(zlib[key], 'name', { value: 'asyncBufferWrapper' })
  Object.defineProperty(zlib[key + 'Sync'], 'name', { value: 'syncBufferWrapper' })
}

// 以解码器的原生错误编号对应公开常量，保留 Node.js 使用的错误名和 errno。
export function brotliStep(stream, input, size) {
  try {
    return stream.decompress(input, size)
  } catch (error) {
    const errno = Number(/Error code (-?\d+)/.exec(error.message)?.[1])
    const name = Object.keys(zlib.constants).find(key => key.startsWith('BROTLI_DECODER_ERROR_') && zlib.constants[key] === errno)
    if (!name) throw error
    throw Object.assign(new Error('Decompression failed'), { errno, code: 'ERR_' + name.slice('BROTLI_DECODER'.length) })
  }
}

function decode(input, store, strict, dictionary) {
  const stream = new DecompressStream(dictionary)
  try {
    let offset = 0
    while (true) {
      const part = brotliStep(stream, input.subarray(offset), 65536)
      try {
        const chunk = part.buf
        store(chunk)
        offset += part.input_offset
        if (part.code === 1) {
          if (strict && offset < input.length) throw trailingData()
          return offset
        }
        if (part.code !== 3 || (!chunk.length && !part.input_offset)) {
          throw Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 })
        }
      } finally {
        part.free()
      }
    }
  } finally {
    stream.free()
  }
}

function operation(format, input, options = {}, consumed) {
  const data = bytes(input)
  const max = outputLimit(options)
  let length = 0
  const parts = []
  const store = chunk => {
    length += chunk.length
    checkOutput(length, max)
    parts.push(Buffer.from(chunk))
  }
  switch (format) {
    case 'brotliCompress': {
      const quality = options.params?.[zlib.constants.BROTLI_PARAM_QUALITY] ?? 6
      if (!Number.isInteger(quality) || quality < 0 || quality > 11) throw new RangeError('Invalid Brotli quality')
      store(brotli(data, { quality, customDictionary: options.dictionary }))
      break
    }
    case 'brotliDecompress': {
      const size = decode(data, store, rejectTrailing(options), options.dictionary)
      consumed?.(size)
      break
    }
    case 'zstdCompress': {
      const level = options.params?.[zlib.constants.ZSTD_c_compressionLevel]
      store(options.dictionary?.length ? compressWithDictionary(data, options.dictionary, level) : zstd(data, level))
      break
    }
    case 'zstdDecompress':
      if (options.dictionary?.length) {
        const decoder = zstdDecoder(options.dictionary, options.rejectGarbageAfterEnd)
        try {
          decoder.write(data, false, store)
          decoder.write(Buffer.alloc(0), true, store)
          consumed?.(decoder.consumed)
        } finally {
          decoder.close()
        }
      } else new Decompress(store).push(data, true)
      break
  }
  return Buffer.concat(parts, length)
}

// RFC 7932 第 9 节。显式中途刷新时输出非末尾的字面数据块，后续仍属于同一个 Brotli 流。
// WASM 的压缩入口只能结束整帧，普通未刷新路径继续使用原编码器。
function literalBlocks(data, first, output) {
  for (let offset = 0; offset < data.length; offset += 65536) {
    const block = data.subarray(offset, offset + 65536)
    const header = Buffer.alloc(3)
    const value = 0x80000 | ((block.length - 1) << 3)
    header.writeUIntLE(first && offset === 0 ? (value << 4) | 0x0b : value, 0, 3)
    output(header)
    output(block)
  }
}

function register(name, codec) {
  const key = name[0].toUpperCase() + name.slice(1)
  const brotliMode = name.startsWith('brotli')
  const encode = name.endsWith('Compress')
  const commands = new WeakMap()
  class Codec {
    #stream
    #parts = []
    #output = 0
    #flushed = false
    #complete = false
    #decoder
    #strict
    #prefix = Buffer.alloc(0)
    #options
    #loader
    constructor(stream, options) {
      this.#stream = stream
      this.#options = options
      this.#loader = name === 'zstdDecompress' && !options.dictionary?.length ? undefined : codec
      if (!brotliMode && options.dictionary?.length) options.dictionary = Buffer.from(options.dictionary)
      this.#strict = rejectTrailing(options) && brotliMode && !encode
    }
    processSync(input) {
      this.#stream.bytesWritten = input.length
      return operation(name, input, this.#options, size => { this.#stream.bytesWritten = size })
    }
    reset() {
      if (name === 'zstdCompress' && this.#flushed && !this.#complete) {
        const message = 'Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far'
        this.#stream.destroy(Object.assign(new Error(message), { code: 'ERR_ZLIB_INCOMPLETE_FRAME', errno: 60 }))
        return
      }
      this.#parts = []
      this.#output = 0
      this.#flushed = this.#complete = false
      this.#prefix = Buffer.alloc(0)
      this.#decoder?.free?.()
      this.#decoder?.close?.()
      this.#decoder = undefined
    }
    flush(kind, callback) {
      const marker = Buffer.alloc(0)
      commands.set(marker, kind ?? 1)
      this.#stream.write(marker, callback)
    }
    #store(bytes) {
      this.#output += bytes.length
      checkOutput(this.#output, outputLimit(this.#options))
      if (bytes.length) this.#stream.push(Buffer.from(bytes))
    }
    #decode(chunk, final) {
      if (this.#complete) {
        if (this.#strict && chunk.length) throw trailingData()
        return
      }
      if (!brotliMode) {
        if (this.#options.dictionary?.length) {
          this.#decoder ??= zstdDecoder(this.#options.dictionary, this.#options.rejectGarbageAfterEnd)
          this.#decoder.write(chunk, final, bytes => this.#store(bytes))
          this.#stream.bytesWritten = this.#decoder.consumed
          if (final) this.#complete = true
          return
        }
        if (this.#prefix.length) {
          chunk = Buffer.concat([this.#prefix, chunk])
          this.#prefix = Buffer.alloc(0)
        }
        if (!this.#decoder && !final && chunk.length < 18) {
          this.#prefix = Buffer.from(chunk)
          return
        }
        this.#decoder ??= new Decompress(data => this.#store(data))
        this.#decoder.push(chunk, final)
        if (final) this.#complete = true
        return
      }
      this.#decoder ??= new DecompressStream(this.#options.dictionary)
      let offset = 0
      while (true) {
        const result = brotliStep(this.#decoder, chunk.subarray(offset), 65536)
        try {
          const data = result.buf
          this.#store(data)
          offset += result.input_offset
          if (result.code === 1) {
            this.#complete = true
            this.#stream.bytesWritten -= chunk.length - offset
            if (this.#strict && offset < chunk.length) throw trailingData()
            break
          }
          if (result.code === 2) break
          if (result.code !== 3 || (!result.input_offset && !data.length)) throw new Error('Invalid Brotli data')
        } finally {
          result.free()
        }
      }
      if (final && !this.#complete && this.#options.finishFlush !== zlib.constants.BROTLI_OPERATION_FLUSH) {
        throw Object.assign(new Error('Unexpected end of file'), { code: 'Z_BUF_ERROR' })
      }
    }
    #drain(final) {
      if (this.#complete) return
      if (!encode) {
        if (final) this.#decode(Buffer.alloc(0), true)
        else if (this.#prefix.length) {
          // 流式解码器等待完整的最大帧头，小于 18 字节的完整帧可在显式刷新时提前交付。
          let output
          try {
            output = operation(name, this.#prefix, this.#options)
          } catch (error) {
            if (error.code === 5) return
            throw error
          }
          this.#prefix = Buffer.alloc(0)
          this.#store(output)
        }
        return
      }
      const data = Buffer.concat(this.#parts)
      this.#parts = []
      if (brotliMode && (!final || this.#flushed)) {
        literalBlocks(data, !this.#flushed, bytes => this.#store(bytes))
        if (final) this.#store(Buffer.of(3))
      } else if (data.length || (final && !this.#flushed)) {
        this.#store(operation(name, data, this.#options))
      }
      if (data.length) this.#flushed = true
      if (final) this.#complete = true
    }
    _transform(chunk, encoding, done) {
      if (this.#loader && !this.#loader.ready) {
        this.#loader.ensure().then(() => {
          if (this.#stream.destroyed) done()
          else this._transform(chunk, encoding, done)
        }, done)
        return
      }
      try {
        const command = commands.get(chunk)
        if (command !== undefined) {
          if (command) this.#drain(command === 2)
        } else {
          if (this.#complete && encode) {
            throw Object.assign(new Error('Compression failed'), { code: 'ERR_BROTLI_COMPRESSION_FAILED' })
          }
          if (!this.#complete || encode) this.#stream.bytesWritten += chunk.length
          if (encode) this.#parts.push(Buffer.from(chunk))
          else this.#decode(chunk, false)
        }
        done()
      } catch (error) {
        done(error)
      }
    }
    _flush(done) {
      if (this.#loader && !this.#loader.ready) {
        this.#loader.ensure().then(() => {
          if (this.#stream.destroyed) done()
          else this._flush(done)
        }, done)
        return
      }
      try {
        this.#drain(true)
        done()
      } catch (error) {
        done(error)
      }
    }
    _destroy(error, done) {
      this.#decoder?.free?.()
      this.#decoder?.close?.()
      this.#decoder = undefined
      this.#parts.length = 0
      done(error)
    }
  }
  installCodec(key, Codec, codec)
}

// 内置的 JS deflate 不导出 deflateParams。由相同编码器取得各级搜索参数，
// 仅在块边界切换匹配策略，保留当前窗口、帧头、字典与校验状态。
const levels = new Map()
function compressionLevel(Base, level) {
  if (!levels.has(level)) {
    const probe = new Base({ level })
    try {
      const state = probe._handle.strm.state
      const fields = ['level', 'good_match', 'max_lazy_match', 'nice_match', 'max_chain_length']
      levels.set(level, Object.fromEntries(fields.map(key => [key, state[key]])))
    } finally {
      probe.close()
    }
  }
  return levels.get(level)
}

// 将压缩库的旧式流接入和其他内置模块相同的 Transform、背压及销毁生命周期。
function legacyStream(name) {
  const Base = zlib[name]
  const decoding = ['Gunzip', 'Inflate', 'InflateRaw', 'Unzip'].includes(name)
  const commands = new WeakMap()
  class CompressionStream {
    #stream
    #codec
    #finished
    #strict
    constructor(stream, options, mode) {
      this.#stream = stream
      this.#strict = rejectTrailing(options) && decoding
      this.#codec = new Base(options)
      // 初始化后的窗口已指定 gzip 头和校验方式。严格模式用单帧处理分支，保留末尾未消费的输入。
      if (this.#strict && (name === 'Gunzip' || name === 'Unzip')) this.#codec._handle.mode = zlib.constants.INFLATE
      if (mode === processSync) return
      stream._read = size => {
        this.#codec.resume()
        Transform.prototype._read.call(stream, size)
      }
      this.#codec.on('data', chunk => {
        if (!stream.push(chunk)) this.#codec.pause()
      })
      this.#codec.on('error', error => stream.destroy(error))
      this.#codec.once('end', () => {
        this.#finished?.()
        this.#finished = null
      })
    }
    processSync(input, flag) {
      const handle = this.#codec._handle
      const buffer = this.#codec._processChunk(input, flag)
      const remaining = handle.strm.avail_in
      this.#stream.bytesWritten = input.length - remaining
      if (this.#strict && remaining) throw trailingData()
      return buffer
    }
    _transform(chunk, encoding, done) {
      const kind = commands.get(chunk)
      if (kind !== undefined) {
        this.#codec.flush(kind, done)
        return
      }
      this.#codec.write(chunk, error => {
        const remaining = decoding ? this.#codec._handle?.strm.avail_in ?? 0 : 0
        this.#stream.bytesWritten += chunk.length - remaining
        done(this.#strict && remaining ? trailingData() : error)
      })
    }
    _flush(done) {
      this.#finished = done
      this.#codec.end()
    }
    _destroy(error, done) {
      this.#finished = null
      this.#codec?.close()
      done(error)
    }
    reset() {
      const handle = this.#codec._handle
      if (name === 'Gzip' && handle.strm.total_out && handle.err !== zlib.constants.Z_STREAM_END) {
        const message = 'Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor'
        this.#stream.destroy(Object.assign(new Error(message), { code: 'ERR_ZLIB_INCOMPLETE_FRAME', errno: -2 }))
        return
      }
      this.#codec.reset()
    }
    flush(kind, callback) {
      const marker = Buffer.alloc(0)
      commands.set(marker, kind)
      this.#stream.write(marker, callback)
    }
    params(level, strategy) {
      // Node 24 仅 DEFLATE 和 DEFLATERAW 改变后续块的压缩参数，GZIP 保持初始压缩级别。
      if (name !== 'Deflate' && name !== 'DeflateRaw') return
      const state = this.#codec._handle.strm.state
      // 无压缩块不维护匹配链，重新启用压缩时丢弃可能已经移出窗口的索引。
      if (!state.level && level) state.head.fill(0)
      Object.assign(state, compressionLevel(Base, Math.trunc(level)), { strategy: Math.trunc(strategy) })
    }
  }
  installCodec(name, CompressionStream)
}

export function compression(wasmCodecs, request) {
  Promise.resolve().then(bindTransform)
  const publicConstants = NODE_ZLIB_CONSTANTS
  zlib.constants = { ...publicConstants, ...Object.fromEntries(Object.entries(zlib).filter(([name]) => name.startsWith('Z_'))) }
  for (const [key, value] of Object.entries(zlib.constants)) {
    if (!key.startsWith('BROTLI_')) zlib[key] ??= value
  }
  zlib.crc32 = (data, value = 0) => {
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) {
      invalidArgumentType('data', 'a string or an instance of Buffer, TypedArray, or DataView', data)
    }
    if (typeof value !== 'number') invalidArgumentType('value', 'of type number', value)
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw Object.assign(new RangeError('Invalid CRC seed'), { code: 'ERR_OUT_OF_RANGE' })
    }
    return crc.buf(bytes(data), value) >>> 0
  }
  Object.defineProperty(zlib.crc32, 'name', { value: 'crc32' })
  for (const name of ['Deflate', 'Inflate', 'DeflateRaw', 'InflateRaw', 'Gzip', 'Gunzip', 'Unzip']) {
    legacyStream(name)
  }
  const zstdCodec = wasmCodecs && typeof WebAssembly === 'object' ? lazyCodec(request, 'zstd', initZstd) : undefined
  register('zstdDecompress', zstdCodec)
  if (wasmCodecs && typeof WebAssembly === 'object') {
    const brotliCodec = lazyCodec(request, 'brotli', async load => initBrotli({ module_or_path: await load() }))
    register('brotliCompress', brotliCodec)
    register('brotliDecompress', brotliCodec)
    register('zstdCompress', zstdCodec)
  }
  const codes = {}
  for (const name of ['Z_OK', 'Z_STREAM_END', 'Z_NEED_DICT', 'Z_ERRNO', 'Z_STREAM_ERROR', 'Z_DATA_ERROR',
    'Z_MEM_ERROR', 'Z_BUF_ERROR', 'Z_VERSION_ERROR']) {
    const code = zlib.constants[name]
    codes[name] = code
    codes[code] = name
  }
  const fields = Object.getOwnPropertyDescriptors(zlib)
  // 底层编解码器仍可使用自己的绑定和标记，只向脚本公开目标版本的常量。
  delete fields.Zlib
  fields.codes = { value: Object.freeze(codes), enumerable: true }
  const constants = Object.create(null)
  for (const [name, value] of Object.entries(zlib.constants)) {
    if (!Object.hasOwn(publicConstants, name)) {
      delete fields[name]
      continue
    }
    Object.defineProperty(constants, name, { value, enumerable: true })
    if (!name.startsWith('BROTLI')) fields[name] = { value }
  }
  fields.constants = { value: constants, enumerable: true }
  for (const name of Object.keys(fields)) {
    if (name.startsWith('create')) fields[name].writable = false
  }
  return Object.create(Object.getPrototypeOf(zlib), fields)
}
