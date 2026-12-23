import path from 'path-browserify'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'

function failure(code, target) {
  return Object.assign(new Error(code + ': ' + target), { code, path: target })
}

function asCallback(promise, callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a callback')
  promise.then(value => callback(null, value), error => callback(error))
}

export class Dir {
  #rows
  #index = 0
  #closed = false

  constructor(folder, rows) {
    this.path = folder
    this.#rows = rows
  }

  readSync() {
    if (this.#closed) throw failure('ERR_DIR_CLOSED', this.path)
    return this.#rows[this.#index++] ?? null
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
  fs.promises.opendir = async (folder, options) =>
    new Dir(folder, await fs.promises.readdir(folder, { ...options, withFileTypes: true }))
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

export function attachHostStreams(fs) {
  class ReadStream extends Readable {
    constructor(file, options = {}) {
      super(typeof options === 'string' ? { encoding: options } : options)
      this.path = file
      this.bytesRead = 0
      this.options = options
    }
    _read() {
      fs.promises.readFile(this.path).then(data => {
        const { start = 0, end = data.length - 1 } = this.options
        const bytes = data.subarray(start, end + 1)
        this.bytesRead = bytes.length
        this.push(bytes)
        this.push(null)
      }, error => this.destroy(error))
    }
  }
  class WriteStream extends Writable {
    constructor(file, options = {}) {
      super({ defaultEncoding: typeof options === 'string' ? options : options.encoding })
      this.path = file
      this.bytesWritten = 0
      this.append = options.flags === 'a'
      this.parts = []
    }
    _write(bytes, encoding, done) {
      if (this.bytesWritten + bytes.length > 1024 * 1024) return done(new RangeError('File too large'))
      this.parts.push(Buffer.from(bytes))
      this.bytesWritten += bytes.length
      done()
    }
    _final(done) {
      const write = this.append ? fs.promises.appendFile : fs.promises.writeFile
      write(this.path, Buffer.concat(this.parts)).then(() => done(), done)
    }
  }
  return Object.assign(fs, {
    ReadStream, FileReadStream: ReadStream, createReadStream: (...args) => new ReadStream(...args),
    WriteStream, FileWriteStream: WriteStream, createWriteStream: (...args) => new WriteStream(...args),
  })
}
