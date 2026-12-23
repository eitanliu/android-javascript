import path from 'path-browserify'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import events from './events'
import { utf8Stream } from './utf8-stream'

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

export function extendVolume(fs) {
  commonFiles(fs)
  fs.Utf8Stream = utf8Stream(fs)
  fs.opendirSync = (folder, options) => new Dir(folder, fs.readdirSync(folder, { ...options, withFileTypes: true }))
  fs.globSync = (pattern, options = {}) => {
    const accept = matches(pattern, options)
    const root = options.cwd ?? '.'
    const todo = ['']
    const results = []
    while (todo.length) {
      const parent = todo.pop()
      for (const entry of fs.readdirSync(path.join(root, parent), { withFileTypes: true })) {
        const next = path.join(parent, entry.name)
        if (accept(next, entry)) results.push(options.withFileTypes ? entry : next)
        if (entry.isDirectory()) todo.push(next)
      }
    }
    return results
  }
  fs.rmSync = (file, options = {}) => {
    let stat
    try {
      stat = fs.lstatSync(file)
    } catch (error) {
      if (options.force && error.code === 'ENOENT') return
      throw error
    }
    if (!stat.isDirectory()) return fs.unlinkSync(file)
    if (!options.recursive || path.resolve(file) === '/') throw failure('ERR_FS_EISDIR', file)
    for (const child of fs.readdirSync(file)) fs.rmSync(path.join(file, child), options)
    fs.rmdirSync(file)
  }
  fs.cpSync = (src, dest, options = {}) => {
    if (options.filter && !options.filter(src, dest)) return
    const from = path.resolve(src)
    const to = path.resolve(dest)
    if (from === to || to.startsWith(from + '/') || from === '/') throw failure('ERR_FS_CP_EINVAL', dest)
    const stat = fs.lstatSync(from)
    if (stat.isSymbolicLink()) throw failure('ENOTSUP', src)
    if (stat.isDirectory()) {
      if (!options.recursive) throw failure('ERR_FS_EISDIR', src)
      fs.mkdirSync(dest, { recursive: true })
      for (const child of fs.readdirSync(src)) fs.cpSync(path.join(src, child), path.join(dest, child), options)
    } else {
      if (options.force === false && fs.existsSync(dest)) {
        if (options.errorOnExist) throw failure('EEXIST', dest)
        return
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest, options.mode ?? 0)
    }
  }
  fs.mkdtempDisposableSync = prefix => {
    const folder = fs.mkdtempSync(prefix)
    const remove = () => fs.rmSync(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.dispose]: remove }
  }
  fs.promises.mkdtempDisposable = async prefix => {
    const temp = fs.mkdtempDisposableSync(prefix)
    const remove = async () => temp.remove()
    return { path: temp.path, remove, [Symbol.asyncDispose]: remove }
  }
  for (const op of ['cp', 'rm']) {
    fs.promises[op] = async (...args) => fs[op + 'Sync'](...args)
    fs[op] = (...args) => asCallback(fs.promises[op](...args.slice(0, -1)), args.at(-1))
  }
  for (const op of ['read', 'write']) {
    const fn = (fd, buffers, position) => {
      let total = 0
      for (const item of buffers) {
        const data = Buffer.from(item.buffer, item.byteOffset, item.byteLength)
        const offset = position == null ? null : position + total
        const size = fs[op + 'Sync'](fd, data, 0, data.length, offset)
        total += size
        if (size < data.length) break
      }
      return total
    }
    fs[op + 'vSync'] = fn
    fs[op + 'v'] = (fd, buffers, ...args) => {
      const callback = args.pop()
      Promise.resolve().then(() => fn(fd, buffers, args[0])).then(n => callback(null, n, buffers), callback)
    }
  }
  fs.promises.watch = async function *(target, options = {}) {
    const watcher = fs.watch(target, options)
    try {
      for await (const [eventType, filename] of events.on(watcher, 'change', { signal: options.signal, close: ['close'] })) {
        yield { eventType, filename }
      }
    } finally {
      watcher.close()
    }
  }
  let cwd = '/'
  process.cwd = () => cwd
  process.chdir = folder => {
    const next = path.resolve(cwd, folder)
    if (!fs.statSync(next).isDirectory()) throw failure('ENOTDIR', folder)
    cwd = next
  }
  const anchored = value => typeof value === 'string' ? path.resolve(cwd, value) : value
  const paths = ['access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'createReadStream',
    'createWriteStream', 'exists', 'lstat', 'mkdir', 'open', 'opendir', 'readFile', 'readdir',
    'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'stat', 'truncate', 'unlink', 'utimes', 'writeFile']
  for (const method of paths) {
    for (const [target, name] of [[fs, method], [fs, method + 'Sync'], [fs.promises, method]]) {
      const fn = target[name]
      if (!fn) continue
      target[name] = function (input, ...args) {
        if (['copyFile', 'cp', 'rename'].includes(method)) args[0] = anchored(args[0])
        return fn.call(this, anchored(input), ...args)
      }
    }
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
