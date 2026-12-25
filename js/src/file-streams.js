import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { attachFileReaders } from './file-readers'
import { attachFileWriters } from './file-writers'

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
  function stream(Base, writing) {
    return class extends Base {
      #opening
      #handle
      #work
      #flush
      #close = () => this.destroy()

      constructor(file, options = {}) {
        if (typeof options === 'string') options = { encoding: options }
        const { start, end, autoClose = true, flags = writing ? 'w' : 'r', mode = 0o666, fd } = options
        position('start', start)
        if (!writing && end !== Infinity) position('end', end)
        if (!writing && start > end) {
          throw Object.assign(new RangeError('Start must not exceed end'), { code: 'ERR_OUT_OF_RANGE' })
        }
        super({
          ...options,
          autoDestroy: autoClose,
          highWaterMark: options.highWaterMark ?? 64 * 1024,
          defaultEncoding: options.encoding ?? 'utf8',
        })
        this.flags = flags
        this.mode = mode
        this.start = start
        this.pos = start
        if (writing) this.bytesWritten = 0
        else {
          this.bytesRead = 0
          this.end = end ?? Infinity
        }
        this.#flush = writing && !!options.flush
        this.fd = null
        if (fd == null) this.path = file
        else if (fd instanceof FileHandle) this.#attach(fd)
        else if (Number.isInteger(fd) && fd >= 0) this.#attach(fromDescriptor(fd))
        else throw Object.assign(new TypeError('Invalid fd'), { code: 'ERR_INVALID_ARG_TYPE' })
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
      _operation(fn) {
        this.#work = fn(this.#handle)
        return this.#work
      }
      async #release() {
        const handle = this.#handle
        if (!handle) return
        handle.off('close', this.#close)
        try {
          await this.#work
          if (this.#flush && handle.fd !== -1) await handle.sync()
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
        if (this.closed) {
          if (callback) queueMicrotask(callback)
          return
        }
        if (callback) this.once('close', callback)
        if (writing && !this.writableFinished) {
          if (!this.autoClose) this.once('finish', () => this.destroy())
          this.end()
        } else this.destroy()
      }
    }
  }

  class ReadStream extends stream(Readable, false) {
    _read(size) {
      const offset = this.pos ?? this.bytesRead
      const length = Math.min(Math.max(1, size), this.end - offset + 1, 64 * 1024)
      if (length <= 0) {
        this.push(null)
        return
      }
      this._operation(handle => handle.read(Buffer.alloc(length), 0, length, this.pos)).then(({ bytesRead, buffer }) => {
        if (this.destroyed) return
        if (this.pos !== undefined) this.pos += bytesRead
        this.bytesRead += bytesRead
        this.push(bytesRead ? buffer.subarray(0, bytesRead) : null)
      }, error => this.destroy(error))
    }
  }

  class WriteStream extends stream(Writable, true) {
    _write(bytes, encoding, done) {
      this._operation(async handle => {
        let offset = 0
        while (offset < bytes.length) {
          const { bytesWritten } = await handle.write(bytes, offset, Math.min(bytes.length - offset, 64 * 1024), this.pos)
          if (!bytesWritten) throw new Error('No write progress')
          this.bytesWritten += bytesWritten
          if (this.pos !== undefined) this.pos += bytesWritten
          offset += bytesWritten
        }
      }).then(() => done(), done)
    }
    destroySoon() {
      this.end()
    }
  }
  return Object.assign(fs, {
    ReadStream, FileReadStream: ReadStream, createReadStream: (...args) => new fs.ReadStream(...args),
    WriteStream, FileWriteStream: WriteStream, createWriteStream: (...args) => new fs.WriteStream(...args),
  })
}
