import path from 'path-browserify'
import { inspect } from 'node-inspect-extracted'
import { hostMethod } from './host-sync'
import { failure, invalidArgumentType } from './platform-operations'
import { directoryError, emptyPath, missingPath, validateFileCall } from './file-api'
import { Dirent, direntType } from './volumes'

function closed() {
  return Object.assign(new Error('Directory handle was closed'), { code: 'ERR_DIR_CLOSED' })
}

function concurrent() {
  return Object.assign(new Error('Cannot do synchronous work on directory handle with concurrent asynchronous operations'), {
    code: 'ERR_DIR_CONCURRENT_OPERATION',
  })
}

function callbackType(callback) {
  if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
}

function settings(file, options) {
  if (options != null && !['object', 'function', 'string'].includes(typeof options)) {
    invalidArgumentType('options', 'one of type string or object', options)
  }
  const input = typeof options === 'string' ? { encoding: options } : options
  const result = { bufferSize: 32, ...input }
  const { encoding, signal } = result
  if (encoding && encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'encoding' is invalid encoding. Received " + inspect(encoding))
  }
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (result.bufferSize === undefined) invalidArgumentType('options.bufferSize', 'of type number', undefined)
  validateFileCall('opendir', [file, result])
  return result
}

function childPath(entry) {
  if (typeof entry.parentPath !== 'string') invalidArgumentType('path', 'of type string', entry.parentPath)
  if (typeof entry.name !== 'string') invalidArgumentType('path', 'of type string', entry.name)
  return path.join(entry.parentPath, entry.name)
}

// 只接受从公开文件接口打开的游标。内存卷保留原始目录读取器，宿主端口在打开时返回授权目录快照。
class Cursor {
  constructor(folder, reader) {
    this.folder = folder
    this.reader = reader
  }
}

function snapshot(folder, rows) {
  let index = 0
  return new Cursor(folder, {
    readSync() {
      return index < rows.length ? rows[index++] : null
    },
  })
}

export function installDirectories(fs, rawPath, memory) {
  const openVolume = memory ? fs.opendirSync : undefined
  const openAsync = memory ? fs.opendir : undefined
  const listing = fs.promises.readdir

  class Dir {
    #root
    #path
    #options
    #children = []
    #buffer = []
    #queue = null
    #closed = false

    constructor(cursor, folder, options) {
      if (cursor == null) {
        throw Object.assign(new TypeError('The "handle" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
      }
      if (!(cursor instanceof Cursor)) invalidArgumentType('handle', 'a directory handle', cursor)
      this.#root = cursor
      this.#path = folder
      this.#options = options
    }

    get path() {
      if (!(#path in this)) {
        throw Object.assign(new TypeError('Value of "this" must be of type Dir'), { code: 'ERR_INVALID_THIS' })
      }
      return this.#path
    }

    processReadResult(folder, items) {
      for (let i = 0; i < items.length; i += 2) {
        this.#buffer.push(new fs.Dirent(items[i], items[i + 1], folder))
      }
    }

    readSyncRecursive(entry) {
      if (this.#closed) throw closed()
      const folder = childPath(entry)
      if (memory) {
        this.#children.push(new Cursor(folder, openVolume(folder)))
        return
      }
      return listing(folder, { withFileTypes: true }).then(rows => {
        if (this.#closed) throw closed()
        this.#children.push(snapshot(folder, rows))
      })
    }

    #fill(cursor) {
      const { encoding, bufferSize } = this.#options
      let count = 0
      while (count < bufferSize) {
        const row = cursor.reader.readSync()
        if (row === null) break
        const entry = memory ? new Dirent(row.name, direntType(row), cursor.folder) : row
        if (encoding === 'buffer') entry.name = Buffer.from(entry.name)
        else if (encoding && encoding !== 'utf8') entry.name = Buffer.from(entry.name).toString(encoding)
        entry.parentPath = cursor.folder
        this.#buffer.push(entry)
        count++
      }
      return count
    }

    #buffered() {
      // 已打开的下级目录依次补充一批，根目录只在缓冲和下级队列都用尽时继续读取。
      while (this.#children.length) {
        const cursor = this.#children.shift()
        if (this.#fill(cursor)) this.#children.push(cursor)
        else cursor.reader.closeSync?.()
        if (this.#buffer.length) break
      }
      return this.#buffer.length > 0
    }

    #take() {
      const entry = this.#buffer.shift()
      if (this.#options.recursive && entry.isDirectory()) {
        if (memory) this.readSyncRecursive(entry)
        else {
          const folder = childPath(entry)
          const rows = this.#root.folders.get(folder)
          if (!rows) throw Object.assign(new Error('No such directory: ' + folder), { code: 'ENOENT', path: folder })
          this.#children.push(snapshot(folder, rows))
        }
      }
      return entry
    }

    readSync() {
      if (this.#closed) throw closed()
      if (this.#queue) throw concurrent()
      return this.#buffered() || this.#fill(this.#root) ? this.#take() : null
    }

    read(callback) {
      if (arguments.length && this.#closed) throw closed()
      if (callback === undefined) return this.#readPromise()
      callbackType(callback)
      this.#read(callback, true)
    }

    #readPromise() {
      return new Promise((resolve, reject) => {
        this.#read((error, entry) => error ? reject(error) : resolve(entry), false)
      })
    }

    #read(callback, defer) {
      if (this.#closed) return callback(closed())
      if (this.#queue) {
        this.#queue.push(() => this.#read(callback, defer))
        return
      }
      if (this.#buffered()) {
        let entry
        try {
          entry = this.#take()
        } catch (error) {
          return callback(error)
        }
        if (defer) process.nextTick(callback, null, entry)
        else callback(null, entry)
        return
      }
      this.#queue = []
      setImmediate(() => {
        // 回调内同步重入时仍为忙碌状态。后续排队的读和关闭在回调退出后按提交顺序开始。
        process.nextTick(() => {
          const queued = this.#queue
          this.#queue = null
          for (const operation of queued) operation()
        })
        let result
        try {
          result = this.#fill(this.#root) ? this.#take() : null
        } catch (error) {
          return callback(error)
        }
        callback(null, result)
      })
    }

    closeSync() {
      if (this.#closed) throw closed()
      if (this.#queue) throw concurrent()
      this.#closed = true
      this.#buffer.length = 0
      for (const cursor of this.#children) cursor.reader.closeSync?.()
      this.#children.length = 0
      this.#root.reader.closeSync?.()
      this.#root = undefined
    }

    close(callback) {
      if (callback === undefined) {
        if (this.#closed) return Promise.reject(closed())
        return new Promise((resolve, reject) => this.#close(error => error ? reject(error) : resolve()))
      }
      callbackType(callback)
      this.#close(callback)
    }

    #close(callback) {
      if (this.#closed) return process.nextTick(callback, closed())
      if (this.#queue) {
        this.#queue.push(() => this.#close(callback))
        return
      }
      this.closeSync()
      setImmediate(callback, null)
    }

    [Symbol.dispose]() {
      if (!this.#closed) this.closeSync()
    }

    async [Symbol.asyncDispose]() {
      if (!this.#closed) await this.close()
    }

    async *entries() {
      try {
        for (let entry; (entry = await this.#readPromise()) !== null;) yield entry
      } finally {
        await this.close()
      }
    }
  }

  Object.defineProperty(Dir.prototype, Symbol.asyncIterator, {
    value: Dir.prototype.entries, writable: true, configurable: true,
  })
  if (!memory) Dir.prototype.readSyncRecursive = hostMethod('readSyncRecursive', Dir.prototype.readSyncRecursive)
  fs.Dir = Dir

  async function fromHost(folder, options) {
    const name = rawPath(folder)
    let rows
    try {
      rows = await listing(name, { withFileTypes: true, recursive: !!options.recursive })
    } catch (error) {
      throw directoryError(error)
    }
    if (!options.recursive) return snapshot(folder, rows)
    const folders = new Map([[name, []]])
    for (const row of rows) {
      folders.get(row.parentPath).push(row)
      if (row.isDirectory()) folders.set(path.join(row.parentPath, row.name), [])
    }
    const root = snapshot(folder, folders.get(name))
    root.folders = folders
    return root
  }

  if (memory) {
    fs.opendirSync = function opendirSync(file, options) {
      const folder = file instanceof URL ? rawPath(file) : file
      const config = settings(folder, options)
      if (emptyPath(folder)) throw directoryError(missingPath('opendir'), true)
      return new Dir(new Cursor(folder, openVolume(rawPath(folder))), folder, config)
    }
  }
  fs.opendir = function opendir(file, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    callbackType(callback)
    const folder = file instanceof URL ? rawPath(file) : file
    const config = settings(folder, options)
    if (emptyPath(folder)) {
      setImmediate(callback, missingPath('opendir'))
      return
    }
    if (memory) {
      openAsync(rawPath(folder), (error, directory) => {
        if (error) callback(error)
        else callback(null, new Dir(new Cursor(folder, directory), folder, config))
      })
    } else {
      fromHost(folder, config).then(cursor => callback(null, new Dir(cursor, folder, config)), error => callback(error))
    }
  }
}
