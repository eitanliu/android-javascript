import { Stream } from '@jspm/core/nodelibs/stream'
import { attachFileReaders } from './file-readers'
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

// 路径流异步打开一次，读取和写入使用同一会话句柄。显式关闭要等当前 I/O 完成。
export function attachFileStreams(fs, FileHandle, fromDescriptor = fd => new FileHandle(fd)) {
  attachFileReaders(FileHandle)
  attachFileWriters(fs, FileHandle)
  const operation = Symbol('fileOperation')
  function stream(Base, writing, name) {
    class FileStream extends Base {
      #opening
      #handle
      #work
      #close = () => this.destroy()

      constructor(file, options) {
        options ??= {}
        if (typeof options === 'string') options = { encoding: options }
        if (typeof options !== 'object') invalidArgumentType('options', 'of type object', options)
        const { start, end, autoClose = true, flags = writing ? 'w' : 'r', mode = 0o666, fd } = options
        if (fd == null) {
          const normalized = rawPath(file)
          if (file instanceof URL) file = normalized
        } else if (typeof fd === 'number') {
          if (!Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) {
            throw Object.assign(new RangeError('Invalid fd'), { code: 'ERR_OUT_OF_RANGE' })
          }
        } else if (!(fd instanceof FileHandle)) {
          invalidArgumentType('options.fd', 'of type number or an instance of FileHandle', fd)
        }
        if (writing && options.flush != null && typeof options.flush !== 'boolean') {
          invalidArgumentType('options.flush', 'of type boolean', options.flush)
        }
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
        this.fd = null
        if (fd == null) {
          this.path = file
          this.flags = flags
          this.mode = mode
        } else this.#attach(fd instanceof FileHandle ? fd : fromDescriptor(fd))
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
        if (this.#handle) return Promise.resolve()
        this.#opening ??= fs.promises.open(this.path, this.flags, this.mode).then(handle => {
          this.#attach(handle)
          this.emit('open', handle.fd)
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
        this.#work = fn(this.#handle)
        return this.#work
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
          await handle.close()
        }
      }
      _destroy(error, done) {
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
    this[operation](handle => handle.read(Buffer.alloc(length), 0, length, this.pos)).then(({ bytesRead, buffer }) => {
      if (this.destroyed) return
      if (this.pos !== undefined) this.pos += bytesRead
      this.bytesRead += bytesRead
      this.push(bytesRead ? buffer.subarray(0, bytesRead) : null)
    }, error => this.destroy(error))
  }

  function write(bytes, encoding, done) {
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
    write.call(this, Buffer.concat(entries.map(entry => entry.chunk)), 'buffer', done)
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
