import {
  ReadableStream as WebReadable, ReadableStreamBYOBReader, ReadableStreamBYOBRequest, WritableStream as WebWritable,
} from 'web-streams-polyfill'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { isShared } from './worker-memory'
import { invalidStreamReceiver } from './web-globals'

const closedPromise = Symbol.for('nodejs.webstream.isClosedPromise')
const controllerError = Symbol.for('nodejs.webstream.controllerErrorFunction')
const completions = new WeakMap()

function invalidState(reason) {
  throw Object.assign(new TypeError('Invalid state: ' + reason), { code: 'ERR_INVALID_STATE' })
}

function checkIteratorResult(result, name) {
  if (result === null || typeof result !== 'object') {
    invalidState('The promise returned by the iterator.' + name + '() method must fulfill with an object')
  }
}

// 只在有读取请求时拉取。创建时捕获 next，取消时再查找 return，并将取消原因传回原迭代器。
Object.assign(WebReadable, {
  from(iterable) {
    const factory = iterable[Symbol.asyncIterator] ?? iterable[Symbol.iterator]
    if (typeof factory !== 'function') {
      throw Object.assign(new TypeError(inspect(iterable) + ' must be iterable'), { code: 'ERR_ARG_NOT_ITERABLE' })
    }
    const iterator = Reflect.apply(factory, iterable, [])
    if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
      invalidState('The iterator method must return an object')
    }
    const next = iterator.next
    return new WebReadable({
      async pull(controller) {
        const step = await Reflect.apply(next, iterator, [])
        checkIteratorResult(step, 'next')
        if (step.done) controller.close()
        else {
          const value = step.value
          const canAwait = value !== null && (typeof value === 'object' || typeof value === 'function')
          controller.enqueue(canAwait ? await value : value)
        }
      },
      async cancel(reason) {
        const finish = iterator.return
        if (finish !== undefined) checkIteratorResult(await Reflect.apply(finish, iterator, [reason]), 'return')
      },
    }, { highWaterMark: 0 })
  },
})

// Node 不把字符串、布尔值等转换成读取长度。TypedArray 以元素计，DataView 以字节计。
const readInto = ReadableStreamBYOBReader.prototype.read
Object.assign(ReadableStreamBYOBReader.prototype, {
  read(view, options = undefined) {
    try {
      // 与锁定流库的读取器校验保持一致。只继承原型的对象也须先被拒绝，不读取其 options.min。
      if (!(this instanceof ReadableStreamBYOBReader) || !Object.hasOwn(this, '_readIntoRequests')) {
        return readInto.call(this, view, options)
      }
      if (!ArrayBuffer.isView(view)) invalidArgumentType('view', 'an instance of Buffer, TypedArray, or DataView', view)
      if (view.buffer.detached || !view.byteLength) invalidState('View or Viewed ArrayBuffer is zero-length or detached')
      const min = options?.min ?? 1
      if (typeof min !== 'number') invalidArgumentType('options.min', 'of type number', min)
      if (!Number.isInteger(min) || min <= 0) {
        const reason = Number.isInteger(min) ? 'greater than 0' : 'an integer'
        const message = "The property 'options.min' must be " + reason + '. Received ' + inspect(min)
        throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      const field = view instanceof DataView ? 'byteLength' : 'length'
      if (min > view[field]) {
        const message = 'The value of "options.min" is out of range. It must be <= view.' + field + '. Received ' + min
        throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
      }
      return readInto.call(this, view, { min })
    } catch (error) {
      return Promise.reject(error)
    }
  },
})

const respondWithView = ReadableStreamBYOBRequest.prototype.respondWithNewView
Object.assign(ReadableStreamBYOBRequest.prototype, {
  respondWithNewView(view) {
    const current = this.view
    if (!current) invalidState('This BYOB request has been invalidated')
    if (!ArrayBuffer.isView(view)) invalidArgumentType('view', 'an instance of Buffer, TypedArray, or DataView', view)
    if (view.buffer.detached) invalidState('Viewed ArrayBuffer is detached')
    const closed = this._associatedReadableByteStreamController._controlledReadableByteStream._state === 'closed'
    if (closed && view.byteLength) invalidState('View is not zero-length')
    if (!closed && !view.byteLength) invalidState('View is zero-length')
    if (view.byteOffset !== current.byteOffset || view.byteLength > current.byteLength ||
        view.buffer.byteLength !== current.buffer.byteLength) {
      throw Object.assign(new RangeError("The argument 'view' is invalid. Received " + inspect(view)), {
        code: 'ERR_INVALID_ARG_VALUE',
      })
    }
    return respondWithView.call(this, view)
  },
})

// 只桥接当前依赖的流状态。finished 不能为观察关闭而取得读写锁，已释放的 reader.closed 也不能代表流的结束。
function observeCompletion() {
  if (completions.has(this)) return completions.get(this)
  const completion = Promise.withResolvers()
  const { resolve, reject } = completion
  let state = this._state
  if (state === 'closed' || state === 'errored') {
    if (state === 'closed') resolve()
    else reject(this._storedError)
    completion.resolve = completion.reject = undefined
  } else {
    Object.defineProperty(this, '_state', {
      configurable: true, enumerable: true,
      get: () => state,
      set: next => {
        state = next
        if (state !== 'closed' && state !== 'errored') return
        Object.defineProperty(this, '_state', { configurable: true, enumerable: true, writable: true, value: state })
        if (state === 'closed') resolve()
        // 可读流先进入 errored，再保存失败原因。
        else queueMicrotask(() => reject(this._storedError))
      },
    })
  }
  completions.set(this, completion)
  return completion
}

// 与 Node 流模块共享状态和中止信号。仅扩展打包的 Web Streams 实现，不修改系统提供的类。
for (const Type of [WebReadable, WebWritable]) {
  const readable = Type === WebReadable
  const state = readable ? 'readable' : 'writable'
  Object.defineProperties(Type.prototype, {
    [Symbol.for('nodejs.stream.' + state)]: { configurable: true, get() { return this._state === state } },
    [Symbol.for('nodejs.stream.errored')]: { configurable: true, get() { return this._state === 'errored' } },
    [closedPromise]: { configurable: true, get: observeCompletion },
    [controllerError]: {
      configurable: true, writable: true,
      value(error) {
        const controller = readable ? this._readableStreamController : this._writableStreamController
        controller.error(error)
      },
    },
  })
}
Object.defineProperty(WebReadable.prototype, Symbol.for('nodejs.stream.disturbed'), {
  configurable: true,
  get() { return this._disturbed },
})

function invalid(name, value = false) {
  throw Object.assign(new TypeError('Invalid ' + name), {
    code: value ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE',
  })
}

function settings(options) {
  if (options === undefined) return {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('options')
  return options
}

// 字节流的 tee 已复制缓冲区并保留 BYOB。普通流显式要求克隆时，要在第一支拿到对象前复制第二支。
export function ReadableStreamTee(source, cloneForBranch2 = false) {
  if (!(source instanceof ReadableStream)) invalid('stream')
  if (typeof cloneForBranch2 !== 'boolean') invalid('cloneForBranch2')
  if (source.locked) {
    throw Object.assign(new TypeError('Invalid state: ReadableStream is locked'), { code: 'ERR_INVALID_STATE' })
  }
  if (!cloneForBranch2 || source._readableStreamController instanceof ReadableByteStreamController) {
    return ReadableStream.prototype.tee.call(source)
  }
  const reader = source.getReader()
  const branches = []
  const reasons = []
  let pending
  let complete
  const closed = new Promise(resolve => { complete = resolve })
  function fail(error) {
    for (const branch of branches) branch?.error(error)
    complete()
  }
  reader.closed.catch(fail)
  function pull() {
    pending ??= reader.read().then(({ done, value }) => {
      if (done) {
        for (const branch of branches) branch?.close()
        complete()
        return
      }
      try {
        const copy = branches[1] && structuredClone(value)
        branches[0]?.enqueue(value)
        branches[1]?.enqueue(copy)
      } catch (error) {
        fail(error)
        reader.cancel(error).catch(() => {})
      }
    }, fail).finally(() => { pending = undefined })
    return pending
  }
  return [0, 1].map(index => new ReadableStream({
    start(controller) {
      branches[index] = controller
    },
    pull,
    cancel(reason) {
      branches[index] = null
      reasons[index] = reason
      if (!branches[1 - index]) complete(reader.cancel(reasons))
      return closed
    },
  }))
}

// Node 端的 _read 和写回调分别控制何时向 Web 端取新块、交付下一次写入。
function fromWeb(Type, readable, writable, options) {
  const { highWaterMark, objectMode = false, encoding, decodeStrings = true, allowHalfOpen = false, signal } = settings(options)
  if (typeof objectMode !== 'boolean') invalid('options.objectMode')
  if (readable && encoding !== undefined && !Buffer.isEncoding(encoding)) invalid('options.encoding', true)
  if (writable && typeof decodeStrings !== 'boolean') invalid('options.decodeStrings')
  if (readable?.locked || writable?.locked) {
    throw Object.assign(new TypeError('Invalid state: ' + (readable?.locked ? 'ReadableStream' : 'WritableStream') + ' is locked'), {
      code: 'ERR_INVALID_STATE',
    })
  }
  const reader = readable?.getReader()
  const writer = writable?.getWriter()
  let ended = !reader
  let finished = !writer
  const config = {
    highWaterMark, objectMode, signal, allowHalfOpen,
    destroy(error, done) {
      const pending = []
      if (!ended) pending.push(reader.cancel(error))
      if (!finished) pending.push(error ? writer.abort(error) : writer.close())
      Promise.allSettled(pending).then(() => done(error))
    },
  }
  if (reader) {
    config.encoding = encoding
    config.read = function () {
      reader.read().then(({ value, done }) => {
        if (this.destroyed) return
        if (done) {
          ended = true
          this.push(null)
        } else {
          this.push(value)
        }
      }).catch(error => this.destroy(error))
    }
  }
  if (writer) {
    config.decodeStrings = decodeStrings
    config.write = (chunk, encoding, done) => {
      writer.write(chunk).then(() => done(), done)
    }
    config.final = done => {
      if (finished) done()
      else writer.close().then(() => done(), done)
    }
  }
  const node = new Type(config)
  reader?.closed.then(() => { ended = true }, error => {
    ended = true
    node.destroy(error)
  })
  writer?.closed.then(() => { finished = true }, error => {
    finished = true
    node.destroy(error)
  })
  return node
}

function readableToWeb(stream, node, options, mapError) {
  if (!node?._readableState) invalid('streamReadable')
  const { type, strategy } = settings(options)
  if (type !== undefined && type !== 'bytes') invalid('options.type', true)
  const highWaterMark = node.readableHighWaterMark
  const queue = type === 'bytes' ? { highWaterMark } : strategy ?? {
    highWaterMark,
    size: chunk => node.readableObjectMode ? 1 : chunk.byteLength ?? chunk.length ?? 1,
  }
  let cancelled = false
  return new ReadableStream({
    type,
    start(controller) {
      const forward = chunk => {
        if (cancelled) return
        // 字节流会转移底层缓冲区，不能把 Node 的共享缓冲区直接交给它。
        const copy = type === 'bytes' || (!node.readableObjectMode && Buffer.isBuffer(chunk))
        controller.enqueue(copy ? Uint8Array.from(chunk) : chunk)
        if (controller.desiredSize <= 0) node.pause()
      }
      const cleanup = stream.finished(node, { writable: false }, error => {
        node.off('data', forward)
        cleanup()
        if (cancelled) return
        if (error) controller.error(mapError ? mapError(error) : error)
        else {
          controller.close()
          controller.byobRequest?.respond(0)
        }
      })
      node.pause()
      node.on('data', forward)
    },
    pull() {
      node.resume()
    },
    cancel(reason) {
      cancelled = true
      node.destroy(reason)
    },
  }, queue)
}

function writableToWeb(stream, node, mapError) {
  if (typeof node?.write !== 'function' || typeof node.on !== 'function') invalid('streamWritable')
  if (node.destroyed || !stream.isWritable(node)) {
    const closed = new WritableStream()
    closed.close()
    return closed
  }
  let closing
  let waiting
  function drain() {
    waiting?.resolve()
    waiting = undefined
  }
  function write(chunk) {
    try {
      if (!node.writableObjectMode) {
        // 普通适配器共享底层内存。压缩流不接受共享输入，失败时同时终止对应的可读端。
        const view = ArrayBuffer.isView(chunk)
        const shared = isShared(view ? chunk.buffer : chunk)
        if (mapError && shared) {
          invalidArgumentType('chunk', 'an instance of ArrayBuffer, Buffer, TypedArray, or DataView', chunk)
        }
        if (view && !(chunk instanceof Uint8Array)) {
          chunk = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        } else if (chunk instanceof ArrayBuffer || (!view && shared)) {
          chunk = new Uint8Array(chunk)
        }
      }
      if (node.write(chunk) || !node.writableNeedDrain) return
    } catch (error) {
      if (mapError) node.destroy(error)
      throw error
    }
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject }
      node.once('drain', drain)
    })
  }
  return new WritableStream({
    start(controller) {
      const cleanup = stream.finished(node, { readable: false }, error => {
        cleanup()
        node.off('drain', drain)
        if (error || !closing) {
          const reason = (mapError && error ? mapError(error) : error) ??
            Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
          waiting?.reject(reason)
          closing?.reject(reason)
          controller.error(reason)
        } else closing.resolve()
      })
    },
    write,
    close() {
      return new Promise((resolve, reject) => {
        closing = { resolve, reject }
        node.end()
      })
    },
    abort(reason) {
      node.destroy(reason)
    },
  }, {
    highWaterMark: node.writableHighWaterMark,
    size: chunk => node.writableObjectMode ? 1 : chunk?.byteLength ?? chunk?.length ?? 1,
  })
}

function compressionError(error) {
  if (error instanceof TypeError || !/^(?:Z_|ERR_BROTLI_)/.test(error.code)) return error
  return Object.assign(new TypeError('', { cause: error }), { code: error.code })
}

// Web 压缩流复用 Node 编解码、背压与销毁过程，解压时只接受完整的单个压缩流。
export function compressionStream(stream, zlib, decode) {
  const formats = {
    gzip: decode ? 'Gunzip' : 'Gzip',
    deflate: decode ? 'Inflate' : 'Deflate',
    'deflate-raw': decode ? 'InflateRaw' : 'DeflateRaw',
    brotli: decode ? 'BrotliDecompress' : 'BrotliCompress',
  }
  class CodecStream {
    #readable
    #writable

    constructor(format) {
      const key = String(format)
      if (!Object.hasOwn(formats, key)) {
        throw Object.assign(new TypeError("Failed to construct '" + CodecStream.name + "': 1st argument '" + key +
          "' is not a valid enum value of type CompressionFormat."), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      const Type = zlib[formats[key]]
      if (!Type) throw new DOMException('Brotli requires WebAssembly', 'NotSupportedError')
      const codec = new Type(decode ? { rejectGarbageAfterEnd: true } : {})
      this.#readable = readableToWeb(stream, codec, undefined, compressionError)
      this.#writable = writableToWeb(stream, codec, compressionError)
    }

    get readable() {
      if (!(#readable in Object(this))) invalidStreamReceiver(this, 'transform')
      return this.#readable
    }

    get writable() {
      if (!(#writable in Object(this))) invalidStreamReceiver(this, 'transform')
      return this.#writable
    }
  }
  for (const name of ['readable', 'writable']) Object.defineProperty(CodecStream.prototype, name, { enumerable: true })
  return CodecStream
}

// 借助流库自身的公开只读访问器校验接收者。只复制原型链的对象没有相应状态；
// 真实请求即使已响应失效，仍需由原方法报告 ERR_INVALID_STATE。
function controllerReceiver(Type, name) {
  if (name === 'ReadableStreamDefaultController') return
  const field = name === 'ReadableStreamBYOBRequest' ? 'view' :
    name === 'WritableStreamDefaultController' ? 'signal' : 'desiredSize'
  const prototype = Type.prototype
  const probe = Object.getOwnPropertyDescriptor(prototype, field).get
  const handler = {
    apply(method, receiver, args) {
      let value
      try {
        value = Reflect.apply(probe, receiver, [])
      } catch {
        throw Object.assign(new TypeError('Value of "this" must be of type ' + name), { code: 'ERR_INVALID_THIS' })
      }
      return method === probe ? value : Reflect.apply(method, receiver, args)
    },
  }
  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (key === 'constructor') continue
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key)
    const kind = descriptor.get ? 'get' : 'value'
    descriptor[kind] = new Proxy(descriptor[kind], handler)
    Object.defineProperty(prototype, key, descriptor)
  }
}

// 控制器和 BYOB 请求只能由对应流创建。保留流库实际创建的原型，使全局入口和模块入口识别同一实例。
export function installControllerTypes(types) {
  // 锁定版 Node 只公开 signal.reason。移除流依赖的旧访问器，不改动其内部中止状态。
  delete types.WritableStreamDefaultController.prototype.abortReason
  for (const name of ['ReadableStreamBYOBRequest', 'ReadableByteStreamController', 'ReadableStreamDefaultController',
    'TransformStreamDefaultController', 'WritableStreamDefaultController']) {
    const Original = types[name]
    controllerReceiver(Original, name)
    const Type = new Proxy(Original, {
      construct() {
        throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
      },
    })
    Original.prototype.constructor = Type
    types[name] = Type
    if (globalThis[name] === Original) globalThis[name] = Type
  }
}

export function installWebAdapters(stream) {
  const { Readable, Writable, Duplex } = stream
  Readable.fromWeb = (source, options) => {
    if (!(source instanceof ReadableStream)) invalid('readableStream')
    return fromWeb(Readable, source, null, options)
  }
  Writable.fromWeb = (target, options) => {
    if (!(target instanceof WritableStream)) invalid('writableStream')
    return fromWeb(Writable, null, target, options)
  }
  Duplex.fromWeb = (pair, options) => {
    if (!(pair?.readable instanceof ReadableStream)) invalid('pair.readable')
    if (!(pair?.writable instanceof WritableStream)) invalid('pair.writable')
    return fromWeb(Duplex, pair.readable, pair.writable, options)
  }
  Readable.toWeb = (source, options) => readableToWeb(stream, source, options)
  Writable.toWeb = target => writableToWeb(stream, target)
  Duplex.toWeb = (duplex, options) => {
    if (!duplex?._readableState || !duplex?._writableState) invalid('duplex')
    return {
      readable: readableToWeb(stream, duplex, options),
      writable: writableToWeb(stream, duplex),
    }
  }
}
