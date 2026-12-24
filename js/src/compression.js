import { Transform } from '@jspm/core/nodelibs/stream'
import zlib from '@jspm/core/nodelibs/zlib'
import crc from 'crc-32'
import initBrotli, { compress as brotli, DecompressStream } from '../node_modules/brotli-wasm/pkg.web/brotli_wasm.js'
import { initialize as initZstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/module.js'
import { compress as zstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/simple/compress.js'
import { Decompress } from 'fzstd'

function outputLimit(options) {
  const size = options.maxOutputLength
  if (size === undefined) return Infinity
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

function bytes(value) {
  if (typeof value === 'string' || value instanceof ArrayBuffer) return Buffer.from(value)
  if (!ArrayBuffer.isView(value)) throw new TypeError('Expected string or binary input')
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function decode(input, store) {
  const stream = new DecompressStream()
  try {
    let offset = 0
    while (true) {
      const part = stream.decompress(input.subarray(offset), 65536)
      try {
        const chunk = part.buf
        store(chunk)
        offset += part.input_offset
        if (part.code === 1) return
        if (part.code !== 3 || (!chunk.length && !part.input_offset)) throw new Error('Invalid Brotli stream')
      } finally {
        part.free()
      }
    }
  } finally {
    stream.free()
  }
}

function operation(format, input, options = {}) {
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
      store(brotli(data, { quality }))
      break
    }
    case 'brotliDecompress':
      decode(data, store)
      break
    case 'zstdCompress':
      store(zstd(data, options.params?.[zlib.constants.ZSTD_c_compressionLevel]))
      break
    case 'zstdDecompress':
      new Decompress(store).push(data, true)
      break
  }
  return Buffer.concat(parts, length)
}

function option(value, min, max) {
  if (typeof value !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new RangeError('Invalid compression option'), { code: 'ERR_OUT_OF_RANGE' })
  }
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

function register(name) {
  const key = name[0].toUpperCase() + name.slice(1)
  const brotliMode = name.startsWith('brotli')
  const encode = name.endsWith('Compress')
  const commands = new WeakMap()
  class Codec extends Transform {
    #parts = []
    #size = 0
    #output = 0
    #flushed = false
    #complete = false
    #decoder
    #prefix = Buffer.alloc(0)
    #options
    constructor(options = {}) {
      super(options)
      this.#options = options
    }
    get bytesWritten() {
      return this.#size
    }
    reset() {
      this.#parts = []
      this.#output = this.#size = 0
      this.#flushed = this.#complete = false
      this.#prefix = Buffer.alloc(0)
      this.#decoder?.free?.()
      this.#decoder = undefined
    }
    close(callback) {
      if (callback) this.once('close', callback)
      this.destroy()
    }
    flush(kind, callback) {
      if (typeof kind === 'function') {
        callback = kind
        kind = undefined
      }
      option(kind ?? 1, 0, brotliMode ? 3 : 2)
      if (this.writableEnded) {
        if (callback) queueMicrotask(callback)
        return
      }
      const marker = Buffer.alloc(0)
      commands.set(marker, kind ?? 1)
      this.write(marker, callback)
    }
    #store(bytes) {
      this.#output += bytes.length
      checkOutput(this.#output, outputLimit(this.#options))
      if (bytes.length) this.push(Buffer.from(bytes))
    }
    #decode(chunk, final) {
      if (this.#complete) return
      if (!brotliMode) {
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
      this.#decoder ??= new DecompressStream()
      let offset = 0
      while (true) {
        const result = this.#decoder.decompress(chunk.subarray(offset), 65536)
        try {
          const data = result.buf
          this.#store(data)
          offset += result.input_offset
          if (result.code === 1) {
            this.#complete = true
            break
          }
          if (result.code === 2) break
          if (result.code !== 3 || (!result.input_offset && !data.length)) throw new Error('Invalid Brotli data')
        } finally {
          result.free()
        }
      }
      if (final && !this.#complete) throw Object.assign(new Error('Unexpected end of file'), { code: 'Z_BUF_ERROR' })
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
      try {
        const command = commands.get(chunk)
        if (command !== undefined) {
          if (command) this.#drain(command === 2)
        } else {
          if (this.#complete && encode) {
            throw Object.assign(new Error('Compression failed'), { code: 'ERR_BROTLI_COMPRESSION_FAILED' })
          }
          this.#size += chunk.length
          if (encode) this.#parts.push(Buffer.from(chunk))
          else this.#decode(chunk, false)
        }
        done()
      } catch (error) {
        done(error)
      }
    }
    _flush(done) {
      try {
        this.#drain(true)
        done()
      } catch (error) {
        done(error)
      }
    }
    _destroy(error, done) {
      this.#decoder?.free?.()
      this.#decoder = undefined
      this.#parts.length = 0
      done(error)
    }
  }
  if (brotliMode) {
    Codec.prototype.params = function (level, strategy, callback) {
      option(level, -1, 9)
      option(strategy, 0, 4)
      // Node 24 的继承接口使用 Z_SYNC_FLUSH，其值在 Brotli 中对应 FINISH。
      this.flush(2, callback)
    }
  }
  Object.defineProperty(Codec, 'name', { value: key })
  zlib[key] = Codec
  zlib['create' + key] = options => new Codec(options)
  zlib[name + 'Sync'] = (input, options) => operation(name, input, options)
  zlib[name] = (input, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') throw new TypeError('Missing compression callback')
    Promise.resolve().then(() => operation(name, input, options)).then(result => callback(null, result), callback)
  }
}

// 将压缩库的旧式流接入和其他内置模块相同的 Transform、背压及销毁生命周期。
function legacyStream(name) {
  const Base = zlib[name]
  class CompressionStream extends Transform {
    #codec
    #finished
    bytesWritten = 0
    constructor(options) {
      super(options)
      this.#codec = new Base(options)
      this.#codec.on('data', chunk => {
        if (!this.push(chunk)) this.#codec.pause()
      })
      this.#codec.on('error', error => this.destroy(error))
      this.#codec.once('end', () => {
        this.#finished?.()
        this.#finished = null
      })
    }
    _read(size) {
      this.#codec.resume()
      super._read(size)
    }
    _transform(chunk, encoding, done) {
      this.bytesWritten += chunk.length
      this.#codec.write(chunk, done)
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
      this.#codec.reset()
      this.bytesWritten = 0
    }
    close(callback) {
      if (callback) this.once('close', callback)
      this.destroy()
    }
    flush(...args) {
      return this.#codec.flush(...args)
    }
    params(...args) {
      return this.#codec.params(...args)
    }
  }
  Object.defineProperty(CompressionStream, 'name', { value: name })
  zlib[name] = CompressionStream
  zlib['create' + name] = options => new CompressionStream(options)
}

export async function compression(wasmCodecs) {
  zlib.constants = { ...NODE_ZLIB_CONSTANTS, ...Object.fromEntries(Object.entries(zlib).filter(([name]) => name.startsWith('Z_'))) }
  for (const [key, value] of Object.entries(zlib.constants)) {
    if (!key.startsWith('BROTLI_')) zlib[key] ??= value
  }
  zlib.crc32 = (data, value = 0) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError('Invalid CRC seed')
    return crc.buf(bytes(data), value) >>> 0
  }
  for (const name of ['Deflate', 'Inflate', 'DeflateRaw', 'InflateRaw', 'Gzip', 'Gunzip', 'Unzip']) {
    legacyStream(name)
  }
  register('zstdDecompress')
  if (wasmCodecs && typeof WebAssembly === 'object') {
    const load = name => android.consumeNamedDataAsArrayBuffer(name)
    await Promise.all([
      load('brotli').then(data => initBrotli(data)),
      initZstd(() => load('zstd')),
    ])
    for (const name of ['brotliCompress', 'brotliDecompress', 'zstdCompress']) register(name)
  }
  const codes = {}
  for (const name of ['Z_OK', 'Z_STREAM_END', 'Z_NEED_DICT', 'Z_ERRNO', 'Z_STREAM_ERROR', 'Z_DATA_ERROR',
    'Z_MEM_ERROR', 'Z_BUF_ERROR', 'Z_VERSION_ERROR']) {
    const code = zlib.constants[name]
    codes[name] = code
    codes[code] = name
  }
  const fields = Object.getOwnPropertyDescriptors(zlib)
  fields.codes.value = Object.freeze(codes)
  return Object.create(Object.getPrototypeOf(zlib), fields)
}
