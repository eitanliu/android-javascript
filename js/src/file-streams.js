import { Stream } from '@jspm/core/nodelibs/stream'
import { attachFileReaders } from './file-readers'
import { installReadFile, validateDescriptor } from './file-api'
import { retainHandle } from './file-handle-state'
import { attachFileWriters } from './file-writers'
import { rawPath } from './files'
import { invalidArgumentType } from './platform-operations'

function position(name, value) {
  if (value === undefined) return
  if (typeof value !== 'number') throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new RangeError('Invalid ' + name), { code: 'ERR_OUT_OF_RANGE' })
  }
}

function requireMethod(io, name) {
  const value = io[name]
  if (typeof value !== 'function') invalidArgumentType('options.fs.' + name, 'of type function', value)
}

function verifyOperations(io, writing, autoClose) {
  if (!writing) requireMethod(io, 'read')
  else {
    if (io.write || !io.writev) requireMethod(io, 'write')
    if (io.writev) requireMethod(io, 'writev')
  }
  if (autoClose) requireMethod(io, 'close')
}

// 自定义文件系统只调用其自身的回调方法。保留 this 和返回的缓冲区，不回退到会话目录。
function invoke(io, method, ...args) {
  return new Promise((resolve, reject) => {
    io[method](...args, (error, size, data) => error ? reject(error) : resolve([size, data]))
  })
}

async function writeCustom(stream, io, data, vector) {
  const method = vector ? 'writev' : 'write'
  let remaining = vector ? data.reduce((size, chunk) => size + chunk.length, 0) : data.length
  let position = stream.pos
  let retries = 0
  do {
    let size
    let output
    try {
      const operation = vector
        ? invoke(io, method, stream.fd, data, position)
        : invoke(io, method, stream.fd, data, 0, remaining, position)
      ;[size, output] = await operation
    } catch (error) {
      if (error?.code !== 'EAGAIN') throw error
      size = 0
    }
    if (stream.destroyed) {
      throw Object.assign(new Error('Cannot call ' + method + ' after a stream was destroyed'), { code: 'ERR_STREAM_DESTROYED' })
    }
    if (!Number.isInteger(size) || size < 0 || size > remaining) {
      throw Object.assign(new RangeError('Invalid bytesWritten'), { code: 'ERR_OUT_OF_RANGE' })
    }
    stream.bytesWritten += size
    remaining -= size
    if (!remaining) return
    // Node 在连续六次没有写入进展后停止重试。短写时只重发未写入的字节。
    retries = size ? 0 : retries + 1
    if (retries > 5) {
      throw Object.assign(new Error(method + ' failed'), { name: 'SystemError', code: 'ERR_SYSTEM_ERROR' })
    }
    if (position !== undefined) position += size
    const buffer = output ?? data
    data = vector ? [Buffer.concat(buffer).subarray(size)] : buffer.subarray(size)
  } while (remaining)
}

// 路径流异步打开一次，读取和写入使用同一会话句柄。显式关闭要等当前 I/O 完成。
export function attachFileStreams(fs, FileHandle, fromDescriptor = fd => new FileHandle(fd)) {
  attachFileReaders(FileHandle, fs)
  installReadFile(fs, FileHandle, fromDescriptor)
  attachFileWriters(fs, FileHandle)
  const operation = Symbol('fileOperation')
  const custom = new WeakMap()
  function stream(Base, writing, name) {
    class FileStream extends Base {
      #opening
      #handle
      #releaseHandle
      #work
      #close = () => this.destroy()

      constructor(file, options) {
        options ??= {}
        if (typeof options === 'string') options = { encoding: options }
        if (typeof options !== 'object') invalidArgumentType('options', 'of type object', options)
        const { start, end, autoClose = true, flags = writing ? 'w' : 'r', mode = 0o666, fd, fs: io } = options
        if (fd == null) {
          if (io) requireMethod(io, 'open')
          const normalized = rawPath(file)
          if (file instanceof URL) file = normalized
        } else if (typeof fd === 'number') {
          if (!Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) {
            throw Object.assign(new RangeError('Invalid fd'), { code: 'ERR_OUT_OF_RANGE' })
          }
        } else if (!(fd instanceof FileHandle)) {
          invalidArgumentType('options.fd', 'of type number or an instance of FileHandle', fd)
        } else if (io) {
          throw Object.assign(new Error('The FileHandle with fs method is not implemented'), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
        } else validateDescriptor(fd.fd)
        if (io) verifyOperations(io, writing, autoClose)
        if (writing && options.flush != null && typeof options.flush !== 'boolean') {
          invalidArgumentType('options.flush', 'of type boolean', options.flush)
        }
        if (io && writing && options.flush != null) requireMethod(io, 'fsync')
        position('start', start)
        if (!writing && end !== Infinity) position('end', end)
        if (!writing && start > end) {
          throw Object.assign(new RangeError('Start must not exceed end'), { code: 'ERR_OUT_OF_RANGE' })
        }
        super({
          ...options,
          autoDestroy: autoClose,
          highWaterMark: options.highWaterMark ?? (writing ? undefined : 64 * 1024),
          decodeStrings: true,
          defaultEncoding: options.encoding ?? options.defaultEncoding,
        })
        if (io) {
          custom.set(this, io)
          if (writing && !io.writev) this._writev = null
        }
        this.fd = null
        if (fd == null) {
          this.path = file
          this.flags = flags
          this.mode = mode
        } else if (io) this.fd = fd
        else if (fd instanceof FileHandle) {
          this.#releaseHandle = retainHandle(fd)
          this.#attach(fd)
        } else this.#attach(fromDescriptor(fd))
        if (writing) this.flush = options.flush ?? false
        this.start = start
        this.pos = start
        if (writing) this.bytesWritten = 0
        else {
          this.bytesRead = 0
          this.end = end ?? Infinity
        }
      }

      get autoClose() {
        return (writing ? this._writableState : this._readableState).autoDestroy
      }
      set autoClose(value) {
        const state = writing ? this._writableState : this._readableState
        state.autoDestroy = !!value
      }
      get pending() {
        return this.fd === null
      }

      #attach(handle) {
        this.#handle = handle
        this.fd = handle.fd
        handle.once('close', this.#close)
      }
      #start() {
        if (this.#handle || custom.has(this) && this.fd != null) return Promise.resolve()
        if (this.#opening) return this.#opening
        const io = custom.get(this)
        const pending = io
          ? invoke(io, 'open', this.path, this.flags, this.mode)
          : fs.promises.open(this.path, this.flags, this.mode)
        this.#opening = pending.then(result => {
          if (io) this.fd = result[0]
          else this.#attach(result)
          this.emit('open', this.fd)
          this.emit('ready')
        })
        return this.#opening
      }
      open() {
        if (!this.destroyed) this.#start().catch(error => this.destroy(error))
      }
      _construct(done) {
        this.#start().then(() => done(), done)
      }
      [operation](fn) {
        if (custom.has(this)) {
          // 回调可以在返回之前同步调用 destroy()，必须先登记再发起 I/O。
          const work = Promise.withResolvers()
          this.#work = work.promise
          const clear = () => {
            if (this.#work === work.promise) this.#work = undefined
          }
          work.promise.then(clear, clear)
          try {
            work.resolve(fn())
          } catch (error) {
            work.reject(error)
          }
          return work.promise
        }
        this.#work = fn(this.#handle)
        return this.#work
      }
      async #releaseCustom(io, error) {
        try {
          await this.#work
        } catch (failure) {
          error ??= failure
        }
        if (writing && this.flush) {
          try {
            await invoke(io, 'fsync', this.fd)
          } catch (failure) {
            error ??= failure
          }
        }
        const closing = invoke(io, 'close', this.fd)
        this.fd = null
        await closing
        return error
      }
      async #release() {
        const handle = this.#handle
        if (!handle) return
        handle.off('close', this.#close)
        try {
          await this.#work
          if (writing && this.flush && handle.fd !== -1) await handle.sync()
        } finally {
          this.fd = null
          await (this.#releaseHandle?.() ?? handle.close())
        }
      }
      _destroy(error, done) {
        const io = custom.get(this)
        if (io && this.fd != null) {
          this.#releaseCustom(io, error).then(done, done)
          return
        }
        // 打开失败时没有句柄需要等待。和 Node 一样在本次销毁中安排 error 和 close。
        if (!this.#handle) return done(error)
        this.#release().then(() => done(error), failure => done(error ?? failure))
      }
      close(callback) {
        if (!writing) {
          if (typeof callback === 'function') Stream.finished(this, callback)
          this.destroy()
          return
        }
        if (this.closed) {
          if (callback) queueMicrotask(callback)
          return
        }
        if (callback) this.once('close', callback)
        if (!this.writableFinished) {
          if (!this.autoClose) this.once('finish', () => this.destroy())
          this.end()
        } else this.destroy()
      }
    }
    const prototype = FileStream.prototype
    if (writing) {
      prototype._write = write
      prototype._writev = writev
      prototype.destroySoon = Base.prototype.end
    } else prototype._read = read
    Object.defineProperty(FileStream, 'name', { value: name })
    Object.defineProperty(prototype, 'autoClose', { configurable: false })
    for (const key of ['open', '_construct', '_destroy', 'close']) {
      Object.defineProperty(prototype, key, { enumerable: true })
    }
    const Type = new Proxy(FileStream, {
      apply(Target, receiver, args) {
        return Reflect.construct(Target, args)
      },
    })
    prototype.constructor = Type
    return Type
  }

  function read(size) {
    const offset = this.pos ?? this.bytesRead
    const length = Math.min(size, this.end - offset + 1)
    if (length <= 0) {
      this.push(null)
      return
    }
    const io = custom.get(this)
    this[operation](handle => {
      const target = Buffer.alloc(length)
      if (!io) return handle.read(target, 0, length, this.pos)
      return invoke(io, 'read', this.fd, target, 0, length, this.pos).then(([bytesRead, buffer = target]) => {
        if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > length) {
          throw Object.assign(new RangeError('Invalid bytesRead'), { code: 'ERR_OUT_OF_RANGE' })
        }
        return { bytesRead, buffer }
      })
    }).then(({ bytesRead, buffer }) => {
      if (this.destroyed) return
      if (this.pos !== undefined) this.pos += bytesRead
      this.bytesRead += bytesRead
      if (!bytesRead) this.push(null)
      else if (io && bytesRead !== buffer.length) this.push(Buffer.from(buffer.subarray(0, bytesRead)))
      else this.push(buffer.subarray(0, bytesRead))
    }, error => {
      if (io && !this.autoClose && !this.destroyed) this.emit('error', error)
      else this.destroy(error)
    })
  }

  function write(bytes, encoding, done) {
    const io = custom.get(this)
    if (io) {
      const vector = !io.write
      this[operation](() => writeCustom(this, io, vector ? [bytes] : bytes, vector)).then(() => done(), done)
      if (this.pos !== undefined) this.pos += bytes.length
      return
    }
    const start = this.pos
    if (start !== undefined) this.pos += bytes.length
    this[operation](async handle => {
      let offset = 0
      while (offset < bytes.length) {
        const cursor = start === undefined ? undefined : start + offset
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, cursor)
        if (!bytesWritten) throw new Error('No write progress')
        this.bytesWritten += bytesWritten
        offset += bytesWritten
      }
    }).then(() => done(), done)
  }
  function writev(entries, done) {
    const chunks = entries.map(entry => entry.chunk)
    const io = custom.get(this)
    if (!io) return write.call(this, Buffer.concat(chunks), 'buffer', done)
    this[operation](() => writeCustom(this, io, chunks, true)).then(() => done(), done)
    if (this.pos !== undefined) {
      for (const chunk of chunks) this.pos += chunk.length
    }
  }

  // 文件模块先于流适配器初始化。在首次取用时继承当前会话实际公开的读写构造器。
  for (const [name, writing] of [['ReadStream', false], ['WriteStream', true]]) {
    let Type
    for (const key of [name, 'File' + name]) {
      let replacement
      let replaced = false
      Object.defineProperty(fs, key, {
        enumerable: true, configurable: true,
        get() {
          if (replaced) return replacement
          return Type ??= stream(writing ? Stream.Writable : Stream.Readable, writing, name)
        },
        set(value) {
          replacement = value
          replaced = true
        },
      })
    }
  }
  fs.createReadStream = (file, options) => new fs.ReadStream(file, options)
  fs.createWriteStream = (file, options) => new fs.WriteStream(file, options)
  return fs
}
