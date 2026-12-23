import EventEmitter from './events'
import path from 'path-browserify'

export function utf8Stream(fs) {
  return class Utf8Stream extends EventEmitter {
    #data = ''
    #ended = false
    #timer
    constructor({ fd, sync = false, fsync = false, append = true, minLength = 0,
      maxLength = 0, periodicFlush = 0, mkdir = false, mode, contentMode = 'utf8' }) {
      super()
      if (typeof fd !== 'string' && !Number.isInteger(fd)) throw new TypeError('Expected a descriptor or path')
      if (contentMode !== 'utf8') throw new TypeError('Only UTF-8 text is supported')
      Object.assign(this, { sync, fsync, append, minLength, maxLength, periodicFlush, mkdir, mode, contentMode })
      this.fd = -1
      this.file = null
      this.writing = false
      const start = () => {
        if (this.#ended) return
        this.#open(fd)
        if (periodicFlush > 0) this.#timer = setInterval(() => this.flush(), periodicFlush)
        if (this.#data.length >= minLength) this.flushSync()
      }
      if (sync) start()
      else queueMicrotask(() => {
        try {
          start()
        } catch (error) {
          this.emit('error', error)
        }
      })
      this.initial = fd
    }
    #open(fd) {
      if (typeof fd === 'string') {
        if (this.mkdir) fs.mkdirSync(path.dirname(fd), { recursive: true })
        this.file = fd
        this.fd = fs.openSync(fd, this.append ? 'a' : 'w', this.mode)
      } else this.fd = fd
      queueMicrotask(() => this.emit('ready'))
    }
    write(text) {
      if (this.#ended) throw new Error('Stream closed')
      if (typeof text !== 'string') throw new TypeError('Expected text')
      if (this.maxLength && this.#data.length + text.length > this.maxLength) {
        this.emit('drop', text)
        return false
      }
      this.#data += text
      if (this.fd >= 0 && this.#data.length >= this.minLength) {
        if (this.sync) this.flushSync()
        else this.flush()
      }
      return true
    }
    flushSync() {
      if (this.fd < 0) throw new Error('Invalid file descriptor')
      if (!this.#data) return
      fs.writeSync(this.fd, this.#data)
      if (this.fsync) fs.fsyncSync(this.fd)
      this.#data = ''
    }
    flush(callback) {
      if (this.#ended) return
      this.writing = true
      queueMicrotask(() => {
        this.writing = false
        if (this.#ended) return
        try {
          this.flushSync()
          this.emit('drain')
          callback?.()
        } catch (error) {
          if (callback) callback(error)
          else this.emit('error', error)
        }
      })
    }
    reopen(file = this.file) {
      if (!file || this.#ended) throw new Error('Cannot reopen this stream')
      this.flushSync()
      fs.closeSync(this.fd)
      this.#open(file)
    }
    end() {
      if (this.#ended) return
      if (this.fd < 0) this.#open(this.initial)
      this.flushSync()
      this.emit('finish')
      this.destroy()
    }
    destroy() {
      if (this.#ended) return
      this.#ended = true
      clearInterval(this.#timer)
      if (this.fd >= 0) fs.closeSync(this.fd)
      this.fd = -1
      queueMicrotask(() => this.emit('close'))
    }
  }
}
