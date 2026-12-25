import path from 'path-browserify'
import { hostMethod } from './host-sync'
import { installGlob } from './glob'

const readChildren = Symbol('readChildren')

// 同步和回调形式按队列遍历，Promise 形式先访问最后收集的子目录。
export function* directoryListing(base, options, promise) {
  const format = typeof options === 'string' ? options : options?.encoding ?? 'utf8'
  const encode = value => format === 'buffer' ? Buffer.from(value)
    : format === 'utf8' ? value : Buffer.from(value).toString(format)
  const items = []
  const pending = ['']
  let index = 0
  while (index < pending.length) {
    const relative = promise ? pending.pop() : pending[index++]
    const folder = relative ? path.join(base, relative) : base
    const rows = yield folder
    for (const entry of rows) {
      const location = path.join(relative, entry.name)
      if (options?.recursive && entry.isDirectory()) pending.push(location)
      if (options?.withFileTypes) {
        entry.name = encode(entry.name)
        entry.parentPath = folder
        items.push(entry)
      } else items.push(encode(location))
    }
  }
  return items
}

function failure(code, target) {
  return Object.assign(new Error(code + ': ' + target), { code, path: target })
}

function asCallback(promise, callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a callback')
  promise.then(value => callback(null, value), error => callback(error))
}

export class Dir {
  #path
  #rows
  #Dirent
  #readdir
  #index = 0
  #closed = false
  #pending = 0

  constructor(handle, folder, options) {
    if (!handle) {
      throw Object.assign(new TypeError('The "handle" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
    }
    this.#path = folder
    this.#rows = handle.rows ?? []
    this.#Dirent = handle.Dirent
    this.#readdir = handle.readdir
  }

  get path() {
    return this.#path
  }

  processReadResult(folder, result) {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    for (let i = 0; i < result.length; i += 2) {
      this.#rows.push(new this.#Dirent(result[i], result[i + 1], folder))
    }
  }

  async [readChildren](entry) {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    const folder = path.join(String(entry.parentPath), String(entry.name))
    const rows = await this.#readdir(folder, { withFileTypes: true })
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    for (const row of rows) this.#rows.push(row)
  }

  readSync() {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    if (this.#pending) throw failure('ERR_DIR_CONCURRENT_OPERATION', this.path)
    return this.#next()
  }

  #next() {
    return this.#index < this.#rows.length ? this.#rows[this.#index++] : null
  }

  read(callback) {
    this.#pending++
    const task = Promise.resolve().then(() => {
      this.#pending--
      if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
      return this.#next()
    })
    if (callback) return asCallback(task, callback)
    return task
  }

  closeSync() {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    if (this.#pending) throw failure('ERR_DIR_CONCURRENT_OPERATION', this.path)
    this.#closed = true
    this.#rows = []
  }

  close(callback) {
    const task = this.#close()
    if (callback) return asCallback(task, callback)
    return task
  }

  async #close() {
    if (this.#pending) await Promise.resolve()
    this.closeSync()
  }

  [Symbol.dispose]() {
    if (!this.#closed) this.closeSync()
  }

  async [Symbol.asyncDispose]() {
    if (!this.#closed) await this.#close()
  }

  async *entries() {
    try {
      for (let entry; (entry = this.readSync()) !== null;) yield entry
    } finally {
      if (!this.#closed) this.closeSync()
    }
  }

  [Symbol.asyncIterator]() {
    return this.entries()
  }
}

Object.defineProperty(Dir.prototype, 'readSyncRecursive', {
  writable: true, configurable: true,
  value: hostMethod('readSyncRecursive', function (entry) {
    return this[readChildren](entry)
  }),
})

export function commonFiles(fs) {
  fs.Dir = Dir
  fs.promises.constants = fs.constants
  async function openDirectory(folder, options) {
    const rows = await fs.promises.readdir(folder, { ...options, withFileTypes: true })
    return new Dir({ rows, Dirent: fs.Dirent, readdir: fs.promises.readdir }, folder, options)
  }
  fs.opendir = function opendir(folder, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    asCallback(openDirectory(folder, options), callback)
  }
  installGlob(fs)
  return fs
}
