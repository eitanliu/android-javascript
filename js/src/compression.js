import { Transform } from '@jspm/core/nodelibs/stream'
import zlib from '@jspm/core/nodelibs/zlib'
import crc from 'crc-32'
import initBrotli, { compress as brotli, DecompressStream } from '../node_modules/brotli-wasm/pkg.web/brotli_wasm.js'
import { initialize as initZstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/module.js'
import { compress as zstd } from '../node_modules/@bokuweb/zstd-wasm/dist/esm/simple/compress.js'
import { Decompress } from 'fzstd'

const budget = 8 * 1024 * 1024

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
  const max = Math.min(options.maxOutputLength ?? budget, budget)
  if (data.length > budget || !Number.isSafeInteger(max) || max < 1) throw new RangeError('Invalid compression size')
  let length = 0
  const parts = []
  const store = chunk => {
    length += chunk.length
    if (length > max) throw new RangeError('Output exceeds maxOutputLength')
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

function register(name) {
  const key = name[0].toUpperCase() + name.slice(1)
  class Codec extends Transform {
    #parts = []
    #size = 0
    #options
    constructor(options) {
      super(options)
      this.#options = options
    }
    get bytesWritten() {
      return this.#size
    }
    reset() {
      this.#parts = []
      this.#size = 0
    }
    close(callback) {
      if (callback) this.once('close', callback)
      this.destroy()
    }
    _transform(chunk, encoding, done) {
      this.#size += chunk.length
      if (this.#size > budget) return done(new RangeError('Input too large'))
      this.#parts.push(Buffer.from(chunk))
      done()
    }
    _flush(done) {
      try {
        const out = operation(name, Buffer.concat(this.#parts), this.#options)
        this.#parts = []
        done(null, out)
      } catch (error) {
        done(error)
      }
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
  return zlib
}
