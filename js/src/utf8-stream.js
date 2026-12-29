import EventEmitter from './events'
import path from 'path-browserify'
import { alternateCall, hostOperation } from './host-sync'
import { invalidArgumentType } from './platform-operations'

function invalid(message, code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError(message), { code })
}

export function utf8Stream(fs, host = false) {
  function call(operation, ...args) {
    return new Promise((resolve, reject) => {
      fs[operation](...args, (error, value) => error ? reject(error) : resolve(value))
    })
  }

  const prepared = Symbol()
  class Utf8Stream extends EventEmitter {
    #options
    #fd = -1
    #file = null
    #parts = []
    #length = 0
    #ended = false
    #closed = false
    #timer
    #tasks = Promise.resolve()
    #pending = 0

    constructor(options = {}, modeToken) {
      super()
      if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
      const fd = options.fd ?? options.dest
      const { sync = false, fsync = false, append = true, minLength = 0,
        maxLength = 0, periodicFlush = 0, mkdir = false, mode, contentMode = 'utf8' } = options
      const maxWrite = options.maxWrite || 16384
      for (const [name, value] of Object.entries({ minLength, maxLength, periodicFlush, maxWrite })) {
        if (typeof value !== 'number') invalidArgumentType('options.' + name, 'of type number', value)
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
          throw Object.assign(new RangeError('Invalid options.' + name), { code: 'ERR_OUT_OF_RANGE' })
        }
      }
      for (const [name, value] of Object.entries({ sync, fsync, append, mkdir })) {
        if (typeof value !== 'boolean') invalidArgumentType('options.' + name, 'of type boolean', value)
      }
      if (minLength >= maxWrite) {
        throw Object.assign(new RangeError('minLength must be smaller than maxWrite'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      if (typeof fd !== 'string' && !Number.isInteger(fd)) invalid('Expected a descriptor or path')
      if (!['utf8', 'buffer'].includes(contentMode)) invalid('Unknown content mode', 'ERR_INVALID_ARG_VALUE')
      this.#options = { sync, fsync, append, minLength, maxLength, periodicFlush, mkdir, mode, contentMode }
      if (host && sync) {
        if (modeToken !== prepared) invalid('Unsupported synchronous log call site', 'ERR_SYNC_CALL_UNSUPPORTED')
        if (typeof fd === 'string') this.#file = fd
        else this.#fd = fd
        return
      }
      if (host) this.flushSync = hostOperation('flushSync', () => {
        if (this.#fd < 0) throw Object.assign(new Error('Invalid file descriptor'), { code: 'ERR_INVALID_STATE' })
        return this.#persist()
      })
      this.#open(fd)
      if (periodicFlush > 0) this.#timer = setInterval(() => this.flush(), periodicFlush).unref()
    }

    static {
      if (host) {
        alternateCall(Utf8Stream, function (options) {
          return Utf8Stream.#openHost(options)
        })
      }
    }

    static async #openHost(options) {
      const stream = new Utf8Stream(options, prepared)
      if (!stream.sync) return stream
      await stream.#openFile(stream.#file ?? stream.#fd)
      stream.write = hostOperation('write', async value => {
        const ready = stream.#buffer(value)
        if (stream.#length >= stream.minLength) await stream.#persist()
        return ready
      })
      stream.flushSync = hostOperation('flushSync', () => stream.#persist())
      stream.reopen = hostOperation('reopen', async (file = stream.file) => {
        if (!file || stream.#ended) throw new Error('Cannot reopen this stream')
        await stream.#persist()
        await call('close', stream.fd)
        await stream.#openFile(file)
        stream.emit('ready')
      })
      stream.end = hostOperation('end', () => stream.#closeFile(true))
      stream.destroy = hostOperation('destroy', () => stream.#closeFile(false))
      if (stream.periodicFlush > 0) stream.#timer = setInterval(() => stream.flush(), stream.periodicFlush).unref()
      setImmediate(() => stream.emit('ready'))
      return stream
    }

    async #openFile(fd) {
      if (typeof fd === 'string') {
        if (this.mkdir) await fs.promises.mkdir(path.dirname(fd), { recursive: true })
        this.#fd = await call('open', fd, this.append ? 'a' : 'w', this.mode)
        this.#file = fd
      } else this.#fd = fd
    }

    async #persist() {
      await this.#tasks
      if (this.#length) await this.#writeBytes(this.#take())
    }

    async #closeFile(complete) {
      if (this.#ended) return
      this.#ended = true
      clearInterval(this.#timer)
      try {
        if (complete) await this.#persist()
        else await this.#tasks
      } finally {
        await call('close', this.#fd)
        this.#closed = true
      }
      if (complete) this.emit('finish')
      this.emit('close')
    }

    get fd() {
      return this.#fd
    }
    get file() {
      return this.#file
    }
    get writing() {
      return !this.#closed && this.#pending > 0
    }
    get sync() {
      return this.#options.sync
    }
    get fsync() {
      return this.#options.fsync
    }
    get append() {
      return this.#options.append
    }
    get minLength() {
      return this.#options.minLength
    }
    get maxLength() {
      return this.#options.maxLength
    }
    get periodicFlush() {
      return this.#options.periodicFlush
    }
    get mode() {
      return this.#options.mode
    }
    get mkdir() {
      return this.#options.mkdir
    }
    get contentMode() {
      return this.#options.contentMode
    }

    #queue(task, callback) {
      this.#pending++
      this.#tasks = this.#tasks.then(async () => {
        try {
          if (!this.#closed) await task()
        } finally {
          this.#pending--
        }
      }).then(() => {
        if (callback) callback(null)
      }, error => {
        if (callback) callback(error)
        else this.emit('error', error)
      })
    }

    #open(fd) {
      const flags = this.append ? 'a' : 'w'
      if (typeof fd === 'number') {
        this.#fd = fd
        process.nextTick(() => this.emit('ready'))
        return
      }
      if (this.sync) {
        if (this.mkdir) fs.mkdirSync(path.dirname(fd), { recursive: true })
        this.#file = fd
        this.#fd = fs.openSync(fd, flags, this.mode)
        process.nextTick(() => this.emit('ready'))
        return
      }
      this.#queue(() => this.#openFile(fd), error => {
        if (error) this.emit('error', error)
        else this.emit('ready')
      })
    }

    #buffer(value) {
      if (this.#ended) throw Object.assign(new Error('Invalid state: Utf8Stream is destroyed'), { code: 'ERR_INVALID_STATE' })
      let data
      if (this.contentMode === 'utf8') {
        if (typeof value !== 'string') invalid('Expected text')
        data = value
      } else {
        if (!ArrayBuffer.isView(value)) invalid('Expected an ArrayBuffer view')
        data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
      if (this.maxLength && this.#length + data.length > this.maxLength) {
        this.emit('drop', data)
      } else {
        this.#parts.push(data)
        this.#length += data.length
      }
      return this.#length < Math.max(16387, this.minLength)
    }
    write(value) {
      const belowLimit = this.#buffer(value)
      if (this.#length >= this.minLength) {
        if (this.sync) this.flushSync()
        else this.flush()
      }
      return belowLimit
    }

    #take() {
      // 字符串模式的刷新阈值按 UTF-16 长度计算，落盘时再编码，以保留跨块的代理对。
      const data = this.contentMode === 'utf8'
        ? Buffer.from(this.#parts.join('')) : Buffer.concat(this.#parts, this.#length)
      this.#parts = []
      this.#length = 0
      return data
    }

    flushSync() {
      if (!fs.writeSync) invalid('Synchronous host writes unavailable', 'ERR_METHOD_NOT_IMPLEMENTED')
      if (this.#fd < 0) throw Object.assign(new Error('Invalid file descriptor'), { code: 'ERR_INVALID_STATE' })
      if (!this.#length) return
      const data = this.#take()
      let written = 0
      while (written < data.length) {
        const size = fs.writeSync(this.#fd, data, written, data.length - written)
        if (!size) throw new Error('No write progress')
        written += size
      }
      if (this.fsync) fs.fsyncSync(this.#fd)
      this.emit('write', written)
    }

    async #writeBytes(data) {
      let written = 0
      while (written < data.length) {
        const size = await call('write', this.#fd, data, written, data.length - written)
        if (!size) throw new Error('No write progress')
        written += size
      }
      if (this.fsync) await call('fsync', this.#fd)
      this.emit('write', written)
    }

    flush(callback = undefined) {
      if (this.#ended) return
      if (this.sync && !host) {
        this.flushSync()
        queueMicrotask(() => callback?.(null))
        return
      }
      const data = this.#take()
      this.#queue(() => this.#writeBytes(data), error => {
        if (!error && !this.writing) this.emit('drain')
        if (callback) callback(error)
        else if (error) this.emit('error', error)
      })
    }

    reopen(file) {
      if (this.#closed) throw Object.assign(new Error('Invalid state: Utf8Stream is destroyed'), { code: 'ERR_INVALID_STATE' })
      if (this.#ended) return
      if (!this.#file && this.writing) {
        this.once('ready', () => this.reopen(file))
        return
      }
      if (!this.#file) throw Object.assign(new Error('Cannot reopen a descriptor'), { code: 'ERR_OPERATION_FAILED' })
      this.flush()
      if (this.sync) fs.closeSync(this.#fd)
      else this.#queue(() => call('close', this.#fd))
      this.#open(file || this.#file)
    }

    #finish(complete) {
      if (this.#ended) return
      if (complete && this.#length) this.flush()
      this.#ended = true
      clearInterval(this.#timer)
      const done = () => {
        this.#closed = true
        if (complete) this.emit('finish')
        this.emit('close')
      }
      if (this.sync) {
        fs.closeSync(this.#fd)
        queueMicrotask(done)
      } else {
        this.#queue(async () => {
          if (this.#fd >= 0) await call('close', this.#fd)
          done()
        })
      }
    }
    end() {
      this.#finish(true)
    }
    destroy() {
      this.#finish(false)
    }
    [Symbol.dispose]() {
      // 同步宿主流的 destroy 是调用点转换入口。释放协议直接发起关闭，完成时仍通过 close 通知。
      if (host && this.sync) this.#closeFile(false).catch(error => this.emit('error', error))
      else this.destroy()
    }
  }
  Object.defineProperty(Utf8Stream, 'name', { value: 'Utf8Stream' })
  return Utf8Stream
}
