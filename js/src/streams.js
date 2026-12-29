import { Stream as stream, streamScheduler } from '@jspm/core/nodelibs/stream'
import { inspect } from 'node-inspect-extracted'
import * as web from 'web-streams-polyfill'
import { installBuffer } from './binary'
import { MemoryBlob, MemoryFile } from './blob'
import { compressionStream, installControllerTypes, installWebAdapters, ReadableStreamTee } from './stream-web'
import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'
import EventEmitter, { initStreamEvents } from './events'
import { installStreamInspection } from './inspect-streams'
import { batchIterator } from './stream-iter'

function bytes(chunk) {
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.from(chunk)
}

function validateDefaultEncoding(value) {
  if (value == null || (typeof value === 'string' && Buffer.isEncoding(value))) return
  const label = typeof value === 'string' ? value : inspect(value)
  throw Object.assign(new TypeError('Unknown encoding: ' + label), { code: 'ERR_UNKNOWN_ENCODING' })
}

const objectEncodings = new WeakMap()
const readableSubclasses = new Set()

// HTTP 类型在引导时已声明。安装会话公开的构造器后，让它们的 super() 也经过相同选项校验和事件初始化。
export function registerReadable(Type) {
  readableSubclasses.add(Type)
}

// 流库会将所有假值替换成 utf8。只在构造器读取选项时检查，让 getter 保持原来的次数和接收者。
function installDefaultEncoding() {
  const handler = {
    get(options, key) {
      const value = options[key]
      if (key === 'defaultEncoding') validateDefaultEncoding(value)
      return value
    },
  }
  const checked = options => options && typeof options === 'object' ? new Proxy(options, handler) : options
  const wrapped = new Map()
  for (const name of ['Readable', 'Writable', 'Duplex', 'Transform', 'PassThrough']) {
    const Base = stream[name]
    function Checked(options) {
      options = checked(options)
      const value = new.target ? Reflect.construct(Base, [options], new.target) : Base.call(this, options)
      // 依赖内部的事件构造器没有转发选项。沿用通用拒绝处理，交由流自己的拒绝钩子销毁实例。
      initStreamEvents(value ?? this, options)
      return value
    }
    const descriptors = Object.getOwnPropertyDescriptors(Base)
    // Readable 从 Stream 继承静态方法。移除依赖加载时复制的旧值，使后续替换能沿继承链生效。
    if (name === 'Readable') {
      for (const key of Object.keys(stream)) delete descriptors[key]
      // 依赖的 default 指向未封装的构造器。模块加载器单独提供 ESM 默认导出，不复制该自引用。
      delete descriptors.default
      // 旧版流库的迭代扩展不属于 Node 24，保留标准异步迭代和现有管道操作。
      delete Base.prototype.asIndexedPairs
    }
    // Writable 的自定义 instanceof 还要识别 Duplex，派生类继续按自身原型判断。
    const instance = descriptors[Symbol.hasInstance]
    if (instance) {
      const check = instance.value
      instance.value = function (value) { return check.call(this === Checked ? Base : this, value) }
    }
    Object.defineProperties(Checked, descriptors)
    const parent = Object.getPrototypeOf(Base)
    Object.setPrototypeOf(Checked, wrapped.get(parent) ?? parent)
    Base.prototype.constructor = Checked
    wrapped.set(Base, Checked)
    stream[name] = Checked
  }
  const from = stream.Readable.from
  for (const Type of readableSubclasses) Object.setPrototypeOf(Type, stream.Readable)
  stream.Readable.from = (iterable, options) => {
    const settings = { ...options }
    const value = from(iterable, checked(settings))
    initStreamEvents(value, settings)
    return value
  }
  for (const State of [stream.Readable.ReadableState, stream.Writable.WritableState]) {
    const values = new WeakMap()
    Object.defineProperty(State.prototype, 'defaultEncoding', {
      get() {
        if (!objectEncodings.has(this)) return values.get(this)
        const encoding = objectEncodings.get(this)
        objectEncodings.delete(this)
        return encoding
      },
      set(value) {
        if (!values.has(this)) validateDefaultEncoding(value)
        values.set(this, value === 'utf-8' ? 'utf8' : value)
      },
    })
  }
}

function installChunks() {
  // 二进制流取任意视图的实际字节范围。对象流不转换视图，也不替调用者填入字符串编码。
  stream._isUint8Array = ArrayBuffer.isView
  const { Readable, Writable, Duplex } = stream
  // 双工流仍有写入队列，销毁时也必须将错误传给尚未刷出的写回调。
  Duplex.prototype.destroy = Writable.prototype.destroy
  for (const name of ['write', 'end']) {
    const original = Writable.prototype[name]
    const method = {
      [name](chunk, encoding, callback) {
        const state = this._writableState
        if (!state.objectMode) {
          if (typeof chunk === 'string' && encoding === 'buffer') validateDefaultEncoding(encoding)
          return original.call(this, chunk, encoding, callback)
        }
        if (name === 'end' && (chunk == null || typeof chunk === 'function')) return original.call(this, chunk, encoding, callback)
        // 底层 _write 在入队前取一次默认编码。只替换这一次读取，不能覆盖 _write 中对流默认值的变更。
        objectEncodings.set(state, typeof encoding === 'function' ? undefined : encoding)
        try {
          return original.call(this, chunk, undefined, typeof encoding === 'function' ? encoding : callback)
        } finally {
          objectEncodings.delete(state)
        }
      },
    }[name]
    Writable.prototype[name] = Duplex.prototype[name] = method
  }
  const setEncoding = Readable.prototype.setEncoding
  Readable.prototype.setEncoding = function setStreamEncoding(encoding) {
    const output = setEncoding.call(this, encoding)
    const state = this._readableState
    // 先到达 EOF 再设置编码时，已缓存的不完整字符也要结算。
    if (state.ended) {
      const tail = state.decoder.end()
      if (tail) {
        const content = state.buffer.join('') + tail
        state.buffer.clear()
        state.buffer.push(content)
        state.length = content.length
      }
    }
    return output
  }
}

// pipe 的写入异常归目标流。仅包装管道自己的 data 监听器，保留调用方直接 write 的同步异常。
function installPipe() {
  const prototype = stream.Readable.prototype
  const originalPipe = prototype.pipe
  const originalOn = prototype.on
  let connecting
  prototype.pipe = function pipe(destination, options) {
    const previous = connecting
    connecting = { source: this, destination }
    try {
      return originalPipe.call(this, destination, options)
    } finally {
      connecting = previous
    }
  }
  prototype.on = prototype.addListener = function on(type, listener) {
    if (type !== 'data' || connecting?.source !== this) return originalOn.call(this, type, listener)
    const { destination } = connecting
    connecting = undefined
    function send(chunk) {
      try {
        listener.call(this, chunk)
      } catch (error) {
        destination.destroy(error)
      }
    }
    send.listener = listener
    return originalOn.call(this, type, send)
  }
}

class AbortError extends Error {
  constructor(options) {
    super('The operation was aborted', options)
    this.code = 'ABORT_ERR'
    this.name = 'AbortError'
  }
}

class StreamIterFlagError extends TypeError {
  constructor() {
    super('The stream/iter API requires the --experimental-stream-iter flag')
    this.code = 'ERR_STREAM_ITER_MISSING_FLAG'
  }
  toString() {
    return this.name + ' [' + this.code + ']: ' + this.message
  }
}

function installInterop(experimentalStreamIter) {
  const { Readable, Writable, finished } = stream
  // 旧式流可能只提供 close 或事件接口。保持源的对象模式，并通过统一的流销毁入口收尾。
  Readable.wrap = function wrap(source, options) {
    return new Readable({
      objectMode: source.readableObjectMode ?? source.objectMode ?? true,
      ...options,
      destroy(error, done) {
        stream.destroy(source, error)
        done(error)
      },
    }).wrap(source)
  }
  constructorNames({ AbortError })
  Object.defineProperty(StreamIterFlagError.prototype, 'constructor', { get: () => TypeError })
  // 默认 Node 环境公开协议方法，但只有进程启动时启用实验选项才能使用批量迭代。
  Readable.prototype[Symbol.for('Stream.toAsyncStreamable')] = function () {
    if (!experimentalStreamIter) throw new StreamIterFlagError()
    return batchIterator(this, finished, AbortError)
  }
  // Duplex 继承读取侧的释放方式。读取侧只忽略本次取消，写入侧也忽略已有的取消错误。
  for (const Type of [Readable, Writable]) {
    const reading = Type === Readable
    Type.prototype[Symbol.asyncDispose] = async function () {
      let reason
      if (!this.destroyed) {
        const complete = reading ? this.readableEnded : this.writableFinished
        reason = complete ? null : new AbortError()
        this.destroy(reason)
      }
      await new Promise((resolve, reject) => {
        finished(this, error => {
          if (error && (reading ? error !== reason : error.name !== 'AbortError')) reject(error)
          else resolve()
        })
      })
    }
  }
}

// end() 停止接收新写入，仍可能有尚未完成的异步写入。无自动销毁时要等待 finish。
function installCompletion() {
  const original = stream.finished
  const promise = stream.promises.finished
  const pending = (value, options) => options?.writable !== false && value?.writableEnded &&
    !value.writableFinished && !value.destroyed && !value._writableState?.autoDestroy
  function finished(value, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    if (!pending(value, options) || typeof callback !== 'function') return original(value, options, callback)
    const signal = options?.signal
    let active = true
    let detach
    function cleanup() {
      active = false
      value.off('finish', complete)
      value.off('close', close)
      value.off('error', done)
      signal?.removeEventListener('abort', abort)
      detach?.()
    }
    function done(error) {
      if (!active) return
      cleanup()
      callback.call(value, error)
    }
    function complete() {
      if (options?.readable !== false && value._readableState && !value.readableEnded) {
        detach = original(value, { ...options, writable: false }, done)
      } else done()
    }
    function close() {
      if (!value.writableFinished) done(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }))
    }
    function abort() {
      done(new AbortError({ cause: signal.reason }))
    }
    value.once('finish', complete)
    value.once('close', close)
    if (options?.error !== false) value.once('error', done)
    if (signal?.aborted) queueMicrotask(abort)
    else signal?.addEventListener('abort', abort, { once: true })
    return cleanup
  }
  stream.finished = finished
  stream.promises.finished = function (value, options) {
    if (!pending(value, options)) return promise(value, options)
    if (options?.cleanup && typeof options.cleanup !== 'boolean') {
      invalidArgumentType('cleanup', 'of type boolean', options.cleanup)
    }
    return new Promise((resolve, reject) => {
      finished(value, options, error => error ? reject(error) : resolve())
    })
  }
  constructorNames({ eos: finished, finished: stream.promises.finished, pipeline: stream.pipeline })
  constructorNames({ pipeline: stream.promises.pipeline })
  const custom = Symbol.for('nodejs.util.promisify.custom')
  Object.defineProperty(finished, custom, Object.getOwnPropertyDescriptor(original, custom))
}

async function buffer(input) {
  const chunks = []
  for await (const chunk of input) chunks.push(bytes(chunk))
  return Buffer.concat(chunks)
}

const consumers = {
  buffer,
  async bytes(input) {
    return Uint8Array.from(await buffer(input))
  },
  async text(input) {
    return (await buffer(input)).toString('utf8')
  },
  async json(input) {
    return JSON.parse(await consumers.text(input))
  },
  async arrayBuffer(input) {
    return Uint8Array.from(await buffer(input)).buffer
  },
  async blob(input) {
    return new Blob([await buffer(input)])
  },
}

export function streamModules(bufferModule, zlib, experimentalStreamIter = false) {
  streamScheduler.nextTick = process.nextTick
  installCompletion()
  constructorNames({ Blob: MemoryBlob, File: MemoryFile }, true)
  const { Stream, Readable, Writable, Duplex, Transform, PassThrough } = stream
  // 所有流及派生的 HTTP 类型共用公开事件构造器，静态默认值也作用于继承入口。
  Object.setPrototypeOf(Stream, EventEmitter)
  // 流在清理监听器后可能留下空槽。只列出仍有监听器的事件，保留符号键。
  Stream.prototype.eventNames = function eventNames() {
    const events = this._events
    return Reflect.ownKeys(events).filter(key => {
      const entry = events[key]
      return typeof entry === 'function' || Array.isArray(entry) && entry.length > 0
    })
  }
  constructorNames({ Stream, Readable, Writable, Duplex, Transform, PassThrough, ReadableStreamTee, Buffer: bufferModule.Buffer })
  // 依赖转发的迭代方法会被打包器改名，保留公共方法的可观察名称和原始调用行为。
  for (const name of ['drop', 'take', 'every', 'filter', 'flatMap', 'forEach', 'find', 'map', 'reduce', 'some', 'toArray', 'compose']) {
    const method = Readable.prototype[name]
    if (method.name !== name) Object.defineProperty(method, 'name', { value: name })
  }
  Object.defineProperty(Readable.prototype, 'compose', { enumerable: true })
  globalThis.Blob ??= MemoryBlob
  globalThis.File ??= MemoryFile
  installBuffer(bufferModule)
  installDefaultEncoding()
  installChunks()
  installPipe()
  installInterop(experimentalStreamIter)
  stream.setDefaultHighWaterMark(false, 64 * 1024)
  stream.duplexPair = options => {
    function side() {
      return new stream.Duplex({
        ...options,
        read() {
          const resume = this.resumePeer
          this.resumePeer = null
          resume?.()
        },
        write(data, encoding, done) {
          if (this.other.destroyed) return done(new Error('Peer closed'))
          if (this.other.push(data)) done()
          else this.other.resumePeer = done
        },
        final(done) {
          this.other.push(null)
          done()
        },
        destroy(error, done) {
          this.resumePeer = null
          // 只在故障端投递原错误，另一端在当前解析栈退出后关闭。正常销毁只通知对端 EOF。
          const peer = this.other
          if (peer && !peer.destroyed) process.nextTick(() => {
            if (peer.destroyed) return
            if (error) peer.destroy()
            else peer.push(null)
          })
          done(error)
        },
      })
    }
    const first = side()
    const second = side()
    first.other = second
    second.other = first
    return [first, second]
  }
  Object.assign(bufferModule, { Blob, File })
  installWebAdapters(stream)
  globalThis.CompressionStream ??= compressionStream(stream, zlib, false)
  globalThis.DecompressionStream ??= compressionStream(stream, zlib, true)
  constructorNames({ CompressionStream, DecompressionStream }, true)
  const webStreams = { ...web, ReadableStreamTee, TextEncoderStream, TextDecoderStream, CompressionStream, DecompressionStream }
  installControllerTypes(webStreams)
  installStreamInspection(webStreams)
  return {
    stream,
    _stream_readable: stream.Readable,
    _stream_writable: stream.Writable,
    _stream_duplex: stream.Duplex,
    _stream_transform: stream.Transform,
    _stream_passthrough: stream.PassThrough,
    'stream/promises': stream.promises,
    'stream/consumers': consumers,
    'stream/web': webStreams,
  }
}
