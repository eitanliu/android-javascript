import { Stream } from '@jspm/core/nodelibs/stream'
import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'

const engines = new WeakMap()
const bounds = [5, 3, 2]

export function range(value, name, minimum, maximum, fallback) {
  if (value === undefined || Number.isNaN(value)) return fallback
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (value < minimum || value > maximum) {
    const expected = '>= ' + minimum + (maximum === Infinity ? '' : ' and <= ' + maximum)
    throw Object.assign(new RangeError('The value of "' + name + '" is out of range. It must be ' +
      expected + '. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
  }
  return value
}

export function parameters(params, prefix, constants) {
  if (!params) return
  const upper = Math.max(...Object.keys(constants).filter(key => key.startsWith(prefix)).map(key => constants[key]))
  const used = new Set()
  for (const key of Object.keys(params)) {
    const index = Number(key)
    if (!(index >= 0 && index <= upper) || used.has(index)) {
      const family = prefix.startsWith('BROTLI') ? 'BROTLI' : 'ZSTD'
      throw Object.assign(new RangeError('Invalid parameter ' + key), { code: 'ERR_' + family + '_INVALID_PARAM' })
    }
    used.add(index)
    const value = params[key]
    if (typeof value !== 'number' && typeof value !== 'boolean') {
      invalidArgumentType('options.params[key]', 'of type number', value)
    }
  }
}

function inherit(Type, Base) {
  Object.setPrototypeOf(Type, Base)
  Object.setPrototypeOf(Type.prototype, Base.prototype)
}

// 共同基类负责 Transform 生命周期。具体编解码器只维护各自的输入、输出和解码状态。
function ZlibBase(opts, format, Engine, sync) {
  const options = { ...opts }
  const dictionary = options.dictionary
  if (dictionary !== undefined) {
    if (ArrayBuffer.isView(dictionary)) {
      options.dictionary = Buffer.from(dictionary.buffer, dictionary.byteOffset, dictionary.byteLength)
    } else if (dictionary instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' && dictionary instanceof SharedArrayBuffer)) {
      options.dictionary = Buffer.from(dictionary)
    } else invalidArgumentType('options.dictionary', 'an instance of Buffer, TypedArray, DataView, or ArrayBuffer', dictionary)
  }
  options.chunkSize = range(options.chunkSize, 'options.chunkSize', 64, Infinity, 16384)
  if (!Number.isFinite(options.chunkSize)) options.chunkSize = 16384
  options.flush = range(options.flush, 'options.flush', 0, bounds[format], 0)
  options.finishFlush = range(options.finishFlush, 'options.finishFlush', 0, bounds[format], format ? 2 : 4)
  options.maxOutputLength = range(options.maxOutputLength, 'options.maxOutputLength', 1,
    Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  if (options.rejectGarbageAfterEnd !== undefined && typeof options.rejectGarbageAfterEnd !== 'boolean') {
    invalidArgumentType('options.rejectGarbageAfterEnd', 'of type boolean', options.rejectGarbageAfterEnd)
  }
  Stream.Transform.call(this, {
    autoDestroy: true, ...options, encoding: null, objectMode: false, writableObjectMode: false, decodeStrings: true,
  })
  this.bytesWritten = 0
  this._chunkSize = options.chunkSize
  this._defaultFlushFlag = options.flush
  this._finishFlushFlag = options.finishFlush
  this._defaultFullFlushFlag = format ? 1 : 3
  this._flushBoundIdx = format
  this._maxOutputLength = options.maxOutputLength
  this._info = options.info
  this._rejectGarbageAfterEnd = options.rejectGarbageAfterEnd === true
  engines.set(this, new Engine(this, options, sync))
}
inherit(ZlibBase, Stream.Transform)

// streamModules 在同一轮会话初始化中安装带编码校验的构造器，原型实例由前后两个入口共享。
export function bindTransform() {
  Object.setPrototypeOf(ZlibBase, Stream.Transform)
}

Object.defineProperty(ZlibBase.prototype, '_closed', {
  enumerable: true, configurable: true,
  get() { return !engines.has(this) },
})
Object.assign(ZlibBase.prototype, {
  reset() {
    const engine = engines.get(this)
    if (!engine) throw Object.assign(new Error('zlib binding closed'), { code: 'ERR_INTERNAL_ASSERTION' })
    return engine.reset()
  },
  _flush(callback) {
    engines.get(this)._flush(callback)
  },
  _final(callback) {
    callback()
  },
  flush(kind, callback) {
    if (typeof kind === 'function') {
      callback = kind
      kind = undefined
    }
    kind = range(kind, 'kind', 0, bounds[this._flushBoundIdx], this._defaultFullFlushFlag)
    if (this.writableFinished) {
      if (callback) process.nextTick(callback)
      return
    }
    if (this.writableEnded) {
      if (callback) this.once('end', callback)
      return
    }
    return engines.get(this).flush(kind, callback)
  },
  close(callback) {
    if (callback) Stream.finished(this, callback)
    this.destroy()
  },
  _destroy(error, callback) {
    const engine = engines.get(this)
    engines.delete(this)
    if (engine) engine._destroy(error, callback)
    else callback(error)
  },
  _transform(chunk, encoding, done) {
    engines.get(this)._transform(chunk, encoding, done)
  },
  _processChunk(chunk, flushFlag, callback) {
    const engine = engines.get(this)
    if (typeof callback === 'function') {
      this.write(chunk, () => this.flush(flushFlag, callback))
      return
    }
    try {
      return engine.processSync(chunk, flushFlag)
    } finally {
      engines.delete(this)
    }
  },
})

function Zlib(options, definition) {
  const { name, Engine, sync } = definition
  const opts = { ...options }
  const header = ['Inflate', 'Gunzip', 'Unzip'].includes(name)
  if (header && (opts.windowBits == null || opts.windowBits === 0)) delete opts.windowBits
  else opts.windowBits = range(opts.windowBits, 'options.windowBits', name === 'Gzip' ? 9 : 8, 15, 15)
  if (name === 'DeflateRaw' && opts.windowBits === 8) opts.windowBits = 9
  opts.level = range(opts.level, 'options.level', -1, 9, -1)
  opts.memLevel = range(opts.memLevel, 'options.memLevel', 1, 9, 8)
  opts.strategy = range(opts.strategy, 'options.strategy', 0, 4, 0)
  ZlibBase.call(this, opts, 0, Engine, sync)
  this._level = opts.level
  this._strategy = opts.strategy
}
inherit(Zlib, ZlibBase)
Zlib.prototype.params = function params(level, strategy, callback) {
  range(level, 'level', -1, 9)
  range(strategy, 'strategy', 0, 4)
  if (this._level === level && this._strategy === strategy) {
    process.nextTick(callback)
    return
  }
  // 等待已排队的写入以及 Z_SYNC_FLUSH 完成。Brotli 的同一操作码表示 FINISH。
  this.flush(2, error => {
    const engine = engines.get(this)
    if (error || this.destroyed || !engine) {
      if (callback) callback(error)
      return
    }
    engine.params?.(level, strategy)
    this._level = level
    this._strategy = strategy
    if (callback) callback()
  })
}

function Brotli(options, definition) {
  parameters(options?.params, 'BROTLI_PARAM_', definition.constants)
  ZlibBase.call(this, options, 1, definition.Engine, definition.sync)
}
inherit(Brotli, Zlib)

class Zstd extends ZlibBase {
  constructor(options, name, Engine, constants) {
    parameters(options?.params, name === 'ZstdCompress' ? 'ZSTD_c_' : 'ZSTD_d_', constants)
    super(options, 2, Engine)
  }
}

constructorNames({ ZlibBase, Zlib, Brotli, Zstd })

export function compressionType(name, Engine, constants) {
  if (name.startsWith('Zstd')) {
    return class extends Zstd {
      constructor(options) {
        super(options, name, Engine, constants)
      }
    }
  }
  const Base = name.startsWith('Brotli') ? Brotli : Zlib
  function Type(options) {
    if (!(this instanceof Type)) return new Type(options)
    Base.call(this, options, { name, Engine, constants, sync: arguments[1] })
  }
  inherit(Type, Base)
  return Type
}
