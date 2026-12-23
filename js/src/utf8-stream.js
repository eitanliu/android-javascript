import EventEmitter from './events'
import path from 'path-browserify'

function invalid(message, code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError(message), { code })
}

export function utf8Stream(fs) {
  function call(operation, ...args) {
    return new Promise((resolve, reject) => {
      fs[operation](...args, (error, value) => error ? reject(error) : resolve(value))
    })
  }

  return class Utf8Stream extends EventEmitter {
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

    constructor(options = {}) {
      super()
      const { fd = options.dest, sync = false, fsync = false, append = true, minLength = 0,
        maxLength = 0, periodicFlush = 0, mkdir = false, mode = 0o666, contentMode = 'utf8' } = options
      if (typeof fd !== 'string' && !Number.isInteger(fd)) invalid('Expected a descriptor or path')
      if (!['utf8', 'buffer'].includes(contentMode)) invalid('Unknown content mode', 'ERR_INVALID_ARG_VALUE')
      if (sync && !fs.writeSync) invalid('The host directory requires asynchronous writes', 'ERR_METHOD_NOT_IMPLEMENTED')
      this.#options = { sync, fsync, append, minLength, maxLength, periodicFlush, mkdir, mode, contentMode }
      this.#open(fd)
      if (periodicFlush > 0) this.#timer = setInterval(() => this.flush(), periodicFlush)
    }

    get fd() {
      return this.#fd
    }
    get file() {
      return this.#file
    }
    get writing() {
      return this.#pending > 0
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
      if (this.sync) {
        if (typeof fd === 'string') {
          if (this.mkdir) fs.mkdirSync(path.dirname(fd), { recursive: true })
          this.#file = fd
          this.#fd = fs.openSync(fd, flags, this.mode)
        } else this.#fd = fd
        queueMicrotask(() => this.emit('ready'))
        return
      }
      this.#queue(async () => {
        if (typeof fd === 'string') {
          if (this.mkdir) await fs.promises.mkdir(path.dirname(fd), { recursive: true })
          this.#fd = await call('open', fd, flags, this.mode)
          this.#file = fd
        } else this.#fd = fd
      }, error => {
        if (error) this.emit('error', error)
        else this.emit('ready')
      })
    }

    write(value) {
      if (this.#ended) throw new Error('Stream closed')
      let data
      if (this.contentMode === 'utf8') {
        if (typeof value !== 'string') invalid('Expected text')
        data = Buffer.from(value)
      } else {
        if (!ArrayBuffer.isView(value)) invalid('Expected an ArrayBuffer view')
        data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
      if (this.maxLength && this.#length + data.length > this.maxLength) {
        this.emit('drop', value)
      } else {
        this.#parts.push(data)
        this.#length += data.length
      }
      const belowLimit = this.#length < Math.max(16387, this.minLength)
      if (this.#length >= this.minLength) {
        if (this.sync) this.flushSync()
        else this.flush()
      }
      return belowLimit
    }

    #take() {
      const data = Buffer.concat(this.#parts, this.#length)
      this.#parts = []
      this.#length = 0
      return data
    }

    flushSync() {
      if (!fs.writeSync) invalid('Synchronous host writes unavailable', 'ERR_METHOD_NOT_IMPLEMENTED')
      if (this.#fd < 0) throw new Error('Invalid file descriptor')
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

    flush(callback) {
      if (this.#ended) return
      if (this.sync) {
        this.flushSync()
        queueMicrotask(() => callback?.(null))
        return
      }
      const data = this.#take()
      this.#queue(async () => {
        let written = 0
        while (written < data.length) {
          const size = await call('write', this.#fd, data, written, data.length - written)
          if (!size) throw new Error('No write progress')
          written += size
        }
        if (this.fsync) await call('fsync', this.#fd)
        this.emit('write', written)
      }, error => {
        if (!error && !this.writing) this.emit('drain')
        if (callback) callback(error)
        else if (error) this.emit('error', error)
      })
    }

    reopen(file = this.#file) {
      if (!file || this.#ended) throw new Error('Cannot reopen this stream')
      this.flush()
      if (this.sync) fs.closeSync(this.#fd)
      else this.#queue(() => call('close', this.#fd))
      this.#open(file)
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
  }
}
