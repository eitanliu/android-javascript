import path from 'path-browserify'
import { hostMethod } from './host-sync'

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

  constructor(folder, rows, Entry, readdir) {
    this.#path = folder
    this.#rows = rows
    this.#Dirent = Entry
    this.#readdir = readdir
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
    return this.#index < this.#rows.length ? this.#rows[this.#index++] : null
  }

  read(callback) {
    const task = Promise.resolve().then(() => this.readSync())
    if (callback) return asCallback(task, callback)
    return task
  }

  closeSync() {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    this.#closed = true
    this.#rows = []
  }

  close(callback) {
    const task = Promise.resolve().then(() => this.closeSync())
    if (callback) return asCallback(task, callback)
    return task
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

Dir.prototype.readSyncRecursive = hostMethod('readSyncRecursive', function (entry) {
  return this[readChildren](entry)
})

function patterns(value) {
  const values = Array.isArray(value) ? value : [value]
  return name => values.some(pattern => path.matchesGlob(name, pattern))
}

function matches(pattern, options = {}) {
  const include = patterns(pattern)
  const exclude = typeof options.exclude === 'function' ? options.exclude : patterns(options.exclude ?? [])
  return (name, entry) => include(name) && !exclude(options.withFileTypes && typeof options.exclude === 'function' ? entry : name)
}

export function commonFiles(fs) {
  fs.Dir = Dir
  fs.promises.constants = fs.constants
  fs.promises.opendir = async (folder, options) => {
    const rows = await fs.promises.readdir(folder, { ...options, withFileTypes: true })
    return new Dir(folder, rows, fs.Dirent, fs.promises.readdir)
  }
  fs.opendir = (folder, ...args) => asCallback(fs.promises.opendir(folder, ...args.slice(0, -1)), args.at(-1))
  fs.openAsBlob = async (file, options) => new Blob([await fs.promises.readFile(file)], options)
  fs.promises.glob = async function *(pattern, options = {}) {
    const accept = matches(pattern, options)
    const root = options.cwd ?? '.'
    const todo = ['']
    while (todo.length) {
      const parent = todo.pop()
      for (const entry of await fs.promises.readdir(path.join(root, parent), { withFileTypes: true })) {
        const next = path.join(parent, entry.name)
        if (accept(next, entry)) yield options.withFileTypes ? entry : next
        if (entry.isDirectory()) todo.push(next)
      }
    }
  }
  fs.glob = (pattern, ...args) => {
    const task = async () => {
      const results = []
      for await (const item of fs.promises.glob(pattern, ...args.slice(0, -1))) results.push(item)
      return results
    }
    asCallback(task(), args.at(-1))
  }
  return fs
}
