import { EventEmitter } from '@jspm/core/nodelibs/events'
import { creationMode, fileMode, ownership, timestamp } from './file-metadata'
import { hostSyncFiles } from './host-sync'
import { attachHostStreams } from './file-streams'

function byteView(value) {
  if (!ArrayBuffer.isView(value)) {
    throw Object.assign(new TypeError('Expected an ArrayBuffer view'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

function range(value, offset = 0, length = value.byteLength - offset) {
  if (typeof offset !== 'number' || typeof length !== 'number') {
    throw Object.assign(new TypeError('Expected a numeric offset and length'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (![offset, length].every(n => Number.isSafeInteger(n) && n >= 0) || offset + length > value.byteLength) {
    throw Object.assign(new RangeError('Buffer bounds exceeded'), { code: 'ERR_OUT_OF_RANGE' })
  }
  return byteView(value).subarray(offset, offset + length)
}

function readPosition(value) {
  if (value == null) return -1
  if (typeof value === 'bigint') {
    if (value >= -1n && value <= 0x7fffffffffffffffn) return String(value)
  } else if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= -1) return value
  } else {
    throw Object.assign(new TypeError('Expected a numeric position'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  throw Object.assign(new RangeError('Read position out of range'), { code: 'ERR_OUT_OF_RANGE' })
}

function callback(task, fn, field, name) {
  if (typeof fn !== 'function') throw new TypeError('Expected a callback')
  task.then(value => field ? fn(null, value[field], value[name]) : fn(null, value), fn)
}

export function fileHandles(fs, request, filename, ready) {
  async function call(op, fd, ...args) {
    try {
      await ready()
      return await request('file', [op, fd, ...args]).promise
    } catch (error) {
      error.syscall = op
      if (/^E[A-Z0-9_]+$/.test(error.message)) {
        error.code = error.message
        error.message += ': ' + op
      } else if (/denied|Outside|Symbolic/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }

  class FileHandle extends EventEmitter {
    #id
    #closing
    constructor(id) {
      super()
      this.#id = id
    }
    get fd() {
      return this.#id
    }
    close() {
      this.#closing ??= call('close', this.#id).then(() => {
        this.#id = -1
        this.emit('close')
      })
      return this.#closing
    }
    async [Symbol.asyncDispose]() {
      await this.close()
    }
    createReadStream(options) {
      return fs.createReadStream(null, { ...options, fd: this })
    }
    createWriteStream(options) {
      return fs.createWriteStream(null, { ...options, fd: this })
    }
    appendFile(data, options) {
      return this.writeFile(data, options)
    }
    async read(buffer = Buffer.alloc(16384), offset, length, position) {
      if (!ArrayBuffer.isView(buffer)) {
        const options = buffer
        buffer = options.buffer ?? Buffer.alloc(16384)
        offset = options
      }
      if (offset && typeof offset === 'object') ({ offset, length, position } = offset)
      const target = range(buffer, offset, length)
      const data = Buffer.from(await call('read', this.fd, target.length, readPosition(position)), 'base64')
      target.set(data)
      return { bytesRead: data.length, buffer }
    }
    async write(buffer, offset, length, position) {
      let raw
      if (typeof buffer === 'string') {
        raw = Buffer.from(buffer, typeof length === 'string' ? length : 'utf8')
        position = offset
      } else {
        if (offset && typeof offset === 'object') ({ offset, length, position } = offset)
        raw = Buffer.from(range(buffer, offset, length))
      }
      if (raw.length > 1024 * 1024) throw new RangeError('File too large')
      const start = Number.isSafeInteger(position) && position >= 0 ? position : -1
      const bytesWritten = await call('write', this.fd, raw.toString('base64'), start)
      return { bytesWritten, buffer }
    }
    async readv(buffers, position) {
      const total = buffers.reduce((n, b) => n + b.byteLength, 0)
      if (total > 1024 * 1024) throw new RangeError('Read too large')
      const { bytesRead, buffer } = await this.read(Buffer.alloc(total), 0, total, position)
      let cursor = 0
      for (const target of buffers) {
        if (cursor >= bytesRead) break
        byteView(target).set(buffer.subarray(cursor, Math.min(cursor + target.byteLength, bytesRead)))
        cursor += target.byteLength
      }
      return { bytesRead, buffers }
    }
    async writev(buffers, position) {
      const data = Buffer.concat(buffers.map(value => Buffer.from(byteView(value))))
      const { bytesWritten } = await this.write(data, 0, data.length, position)
      return { bytesWritten, buffers }
    }
    async readFile(options) {
      const size = (await this.stat()).size
      if (size > 1024 * 1024) throw new RangeError('File too large')
      const { buffer, bytesRead } = await this.read(Buffer.alloc(size))
      const data = buffer.subarray(0, bytesRead)
      const encoding = typeof options === 'string' ? options : options?.encoding
      return encoding ? data.toString(encoding) : data
    }
    async writeFile(data, options) {
      const encoding = typeof options === 'string' ? options : options?.encoding
      const raw = Buffer.from(data, encoding)
      let offset = 0
      while (offset < raw.length) {
        const { bytesWritten } = await this.write(raw, offset)
        if (!bytesWritten) throw new Error('No write progress')
        offset += bytesWritten
      }
    }
    async stat(options) {
      return new fs.Stats(await call('stat', this.fd), options)
    }
    async chmod(mode) {
      await call('chmod', this.fd, fileMode(mode))
    }
    async chown(uid, gid) {
      await call('chown', this.fd, ...ownership(uid, gid))
    }
    async utimes(atime, mtime) {
      await call('utimes', this.fd, timestamp(atime), timestamp(mtime))
    }
    async truncate(length = 0) {
      await call('truncate', this.fd, length)
    }
    async sync() {
      await call('sync', this.fd)
    }
    async datasync() {
      await call('datasync', this.fd)
    }
  }

  fs.promises.open = async (file, flags, mode) => {
    const target = filename(file)
    if (flags == null) flags = 'r'
    if (typeof flags === 'number') {
      if (!Number.isInteger(flags) || flags < -0x80000000 || flags > 0x7fffffff) {
        throw Object.assign(new RangeError('Flags out of range'), { code: 'ERR_OUT_OF_RANGE' })
      }
    } else if (typeof flags !== 'string') {
      throw Object.assign(new TypeError('Invalid flags'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    try {
      return new FileHandle(await call('open', target, flags, creationMode(mode)))
    } catch (error) {
      if (error.code === 'ERR_INVALID_ARG_VALUE') {
        throw Object.assign(new TypeError('Invalid flags'), { code: error.code })
      }
      error.path = file
      throw error
    }
  }
  for (const name of ['readFile', 'writeFile', 'appendFile']) {
    const byPath = fs.promises[name]
    fs.promises[name] = (file, ...args) => file instanceof FileHandle ? file[name](...args) : byPath(file, ...args)
    const byCallback = fs[name]
    fs[name] = (file, ...args) => {
      if (typeof file !== 'number') return byCallback(file, ...args)
      const fn = args.pop()
      callback(new FileHandle(file)[name](...args), fn)
    }
  }
  fs.open = (file, ...args) => {
    const fn = args.pop()
    callback(fs.promises.open(file, ...args).then(handle => handle.fd), fn)
  }
  for (const [name, method] of Object.entries({
    close: 'close', fstat: 'stat', fsync: 'sync', fdatasync: 'datasync', ftruncate: 'truncate',
    fchmod: 'chmod', fchown: 'chown', futimes: 'utimes',
  })) {
    fs[name] = (fd, ...args) => {
      const fn = args.pop()
      if (name === 'fchown') ownership(...args)
      callback(new FileHandle(fd)[method](...args), fn)
    }
  }
  for (const method of ['read', 'readv', 'write', 'writev']) {
    fs[method] = (fd, ...args) => {
      const fn = args.pop()
      const field = method.startsWith('read') ? 'bytesRead' : 'bytesWritten'
      callback(new FileHandle(fd)[method](...args), fn, field, method.endsWith('v') ? 'buffers' : 'buffer')
    }
  }
  attachHostStreams(fs, FileHandle)
  return hostSyncFiles(fs, fd => new FileHandle(fd))
}
