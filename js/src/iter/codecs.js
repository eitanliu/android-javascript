import binding from '@jspm/core/nodelibs/zlib'
import { CompressStream, DecompressStream } from '../../node_modules/brotli-wasm-custom-dictionary/pkg.web/brotli_wasm.js'
import { brotliStep, codecLoader } from '../compression'
import { parameters, range } from '../compression-types'
import { alternateCall } from '../host-sync'
import { invalidArgumentType } from '../platform-operations'
import { codecTransform } from './protocol'
import { zstdDecoder } from './zstd-frames'
import { compressWithDictionary } from './zstd-dictionary'

const batchSize = 64 * 1024

function dictionary(input) {
  if (input === undefined) return
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (input instanceof ArrayBuffer || typeof SharedArrayBuffer === 'function' && input instanceof SharedArrayBuffer) {
    return Buffer.from(input)
  }
  invalidArgumentType('options.dictionary', 'an instance of Buffer, TypedArray, DataView, or ArrayBuffer', input)
}

// 同一转换描述符可用于多个管道。每次遍历重新分配窗口、字典、输出缓冲区和错误状态。
function deflateEngine(zlib, format, encode, options, size) {
  const constants = zlib.constants
  const bits = range(options.windowBits, 'options.windowBits', 8, 15, 15)
  const level = range(options.level, 'options.level', -1, 9, 4)
  const memory = range(options.memLevel, 'options.memLevel', 1, 9, 9)
  const strategy = range(options.strategy, 'options.strategy', 0, 4, 0)
  const dict = dictionary(options.dictionary)
  const mode = format === 'Gzip' ? (encode ? constants.GZIP : constants.GUNZIP) :
    (encode ? constants.DEFLATE : constants.INFLATE)
  let failure
  function start() {
    const engine = new binding.Zlib(mode)
    engine.onerror = (message, errno) => {
      failure = Object.assign(new Error(message), { errno, code: zlib.codes[errno] })
    }
    engine.init(Math.trunc(bits), Math.trunc(level), Math.trunc(memory), Math.trunc(strategy), dict)
    if (failure) throw failure
    // 初始化已选中 gzip 帧格式。禁用依赖内置的自动 reset，按输入块的实际消费位置打开下一帧。
    if (mode === constants.GUNZIP) engine.mode = constants.INFLATE
    return engine
  }
  let engine = start()
  return {
    write(chunk, end, emit) {
      const flush = end ? constants.Z_FINISH : constants.Z_NO_FLUSH
      let offset = 0
      for (;;) {
        if (mode === constants.GUNZIP && engine.err === constants.Z_STREAM_END) {
          if (offset === chunk.length || chunk[offset] === 0) break
          engine.close()
          engine = start()
        }
        const output = Buffer.allocUnsafe(size)
        const result = engine.writeSync(flush, chunk, offset, chunk.length - offset, output, 0, size)
        if (failure) throw failure
        const [unread, unused] = result
        if (unused < size) emit(unused ? output.subarray(0, size - unused) : output)
        offset = chunk.length - unread
        if (engine.err === constants.Z_STREAM_END) {
          if (mode === constants.GUNZIP && unread) continue
          break
        }
        if (unused) break
      }
    },
    close() { engine.close() },
  }
}

function brotliEngine(zlib, encode, options, size) {
  const constants = zlib.constants
  const quality = options.params?.[constants.BROTLI_PARAM_QUALITY] ?? 6
  const engine = encode ? new CompressStream(quality, options.dictionary) : new DecompressStream(options.dictionary)
  let complete = false
  return {
    write(chunk, end, emit) {
      if (complete) return
      let cursor = 0
      while (!complete) {
        const data = chunk.subarray(cursor)
        const result = encode ? engine.compress(end ? undefined : data, size) : brotliStep(engine, data, size)
        try {
          cursor += result.input_offset
          const bytes = result.buf
          if (bytes.length) emit(Buffer.from(bytes))
          complete = result.code === 1
          if (result.code !== 3) break
        } finally {
          result.free()
        }
      }
      if (end && !complete) throw Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 })
    },
    close() { engine.free() },
  }
}

function zstdEngine(zlib, encode, options) {
  const { pledgedSrcSize } = options
  if (pledgedSrcSize !== undefined) {
    if (typeof pledgedSrcSize !== 'number') {
      throw Object.assign(new TypeError('pledgedSrcSize must be a number'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (!Number.isSafeInteger(pledgedSrcSize) || pledgedSrcSize < 0) {
      const message = Number.isSafeInteger(pledgedSrcSize) ? 'non-negative' : 'a safe integer'
      throw Object.assign(new RangeError('pledgedSrcSize must be ' + message), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  if (!encode) return zstdDecoder(options.dictionary)
  const chunks = []
  let length = 0
  return {
    write(chunk, end, emit) {
      length += chunk.byteLength
      if (pledgedSrcSize !== undefined && (length > pledgedSrcSize || end && length !== pledgedSrcSize)) {
        throw Object.assign(new Error('Src size is incorrect'), { code: 'ZSTD_error_srcSize_wrong', errno: 72 })
      }
      // 当前编码器只提供整帧接口，在结束标记处输出一个完整帧，不将每个输入块分别编码。
      if (!end) chunks.push(Buffer.from(chunk))
      else {
        const data = Buffer.concat(chunks, length)
        chunks.length = 0
        if (options.dictionary?.length) {
          const level = options.params?.[zlib.constants.ZSTD_c_compressionLevel]
          emit(compressWithDictionary(data, options.dictionary, level))
        } else emit(zlib.zstdCompressSync(data, { params: options.params }))
      }
    },
    close() { chunks.length = 0 },
  }
}

function openTransform(zlib, format, encode, options) {
  const size = Math.floor(range(options.chunkSize, 'options.chunkSize', 64, Infinity, batchSize))
  if (!Number.isFinite(size)) {
    throw Object.assign(new RangeError('The value of "options.chunkSize" is out of range. It must be a finite number. Received ' + size),
      { code: 'ERR_OUT_OF_RANGE' })
  }
  let engine
  if (format === 'Gzip' || format === 'Deflate') {
    engine = deflateEngine(zlib, format, encode, options, size)
  } else {
    const dict = dictionary(options.dictionary)
    const params = options.params
    if (params !== undefined && (params === null || typeof params !== 'object')) {
      invalidArgumentType('options.params', 'of type object', params)
    }
    parameters(params, format === 'Brotli' ? 'BROTLI_PARAM_' : encode ? 'ZSTD_c_' : 'ZSTD_d_', zlib.constants)
    engine = format === 'Brotli' ? brotliEngine(zlib, encode, { params, dictionary: dict }, size) :
      zstdEngine(zlib, encode, { params, dictionary: dict, pledgedSrcSize: options.pledgedSrcSize })
  }
  const parts = []
  function emit(buffer) {
    for (let i = 0; i < buffer.length; i += size) {
      const view = buffer.subarray(i, i + size)
      if (view.length === view.buffer.byteLength) parts.push(view)
      else {
        // 部分填充不能把池中其它字节暴露给消费者。保留独占 Buffer，单块读取能直接返回它。
        const part = Buffer.allocUnsafeSlow(view.length)
        part.set(view)
        parts.push(part)
      }
    }
  }
  return {
    *feed(batch) {
      if (batch === null) engine.write(Buffer.alloc(0), true, emit)
      else for (const part of batch) engine.write(part, false, emit)
      let start = 0
      let length = 0
      for (let i = 0; i < parts.length; i++) {
        length += parts[i].byteLength
        if (length >= batchSize) {
          yield parts.slice(start, i + 1)
          start = i + 1
          length = 0
        }
      }
      if (start < parts.length) yield parts.slice(start)
      parts.length = 0
    },
    close() {
      parts.length = 0
      engine.close()
    },
  }
}

function descriptor(zlib, format, encode, sync, loader, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
  if (sync) {
    return {
      __proto__: null,
      *transform(source) {
        if (loader && !loader.ready) {
          throw Object.assign(new Error(format + ' requires a supported initial call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
        }
        const state = openTransform(zlib, format, encode, options)
        try {
          for (const batch of source) yield* state.feed(batch)
        } finally {
          state.close()
        }
      },
    }
  }
  return codecTransform(async function* transform(source, { signal }) {
    signal.throwIfAborted()
    if (loader && !loader.ready) await loader.ensure()
    signal.throwIfAborted()
    const state = openTransform(zlib, format, encode, options)
    let complete = false
    try {
      for await (const batch of source) {
        signal.throwIfAborted()
        if (batch === null && complete) continue
        complete ||= batch === null
        for (const value of state.feed(batch)) {
          signal.throwIfAborted()
          yield value
        }
      }
      signal.throwIfAborted()
      if (!complete) yield* state.feed(null)
    } finally {
      state.close()
    }
  })
}

export function codecModules(zlib) {
  const api = {}
  for (const encode of [true, false]) {
    for (const sync of [false, true]) {
      for (const format of ['Gzip', 'Deflate', 'Brotli', 'Zstd']) {
        const method = (encode ? 'compress' : 'decompress') + format + (sync ? 'Sync' : '')
        const op = format.toLowerCase() + (encode ? 'CompressSync' : 'DecompressSync')
        const codec = codecLoader(zlib[op])
        // 普通 Zstd 解压仍由 fzstd 处理。仅字典帧需要与压缩入口共享同一份 WASM 实例。
        const dictCodec = !encode && format === 'Zstd' ? codecLoader(zlib.zstdCompressSync) : undefined
        const loaderFor = options => codec ?? (dictCodec && options?.dictionary?.byteLength ? dictCodec : undefined)
        const factory = {
          [method](options = {}) {
            return descriptor(zlib, format, encode, sync, loaderFor(options), options)
          },
        }[method]
        if (sync && (codec || dictCodec)) alternateCall(factory, async (...args) => {
          const value = factory(...args)
          const loader = loaderFor(args[0])
          if (loader && !loader.ready) await loader.ensure()
          return value
        })
        api[method] = factory
      }
    }
  }
  return api
}
