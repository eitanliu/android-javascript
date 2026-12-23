import path from 'path-browserify'
import { canonical } from './resolver'
import { commonFiles, attachHostStreams } from './volumes'
import { memoryVolume } from './memory-volume'
import { pathModules } from './paths'
import { fileHandles } from './file-handles'
import { creationMode, fileMode, ownership, StatFs, timestamp } from './file-metadata'
import { fileWatches } from './file-watch'
import { utf8Stream } from './utf8-stream'

export function memoryFiles(sources, heapBytes) {
  // 仅选择内存模式时创建虚拟卷，不调用宿主文件端口。
  const fs = memoryVolume(heapBytes)
  const paths = new Set()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (paths.has(file)) throw new Error('Duplicate module ' + file)
    paths.add(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  return fs
}

class Dirent {
  constructor(data) {
    Object.assign(this, data)
  }
  isDirectory() {
    return this.directory
  }
  isFile() {
    return !this.directory && !this.link && this.mode !== 0 && this.mode !== 0n
  }
  isSymbolicLink() {
    return !!this.link
  }
}

class Stats extends Dirent {
  constructor(data, options) {
    super(data)
    if (options?.bigint) {
      for (const key of Object.keys(data)) {
        if (typeof data[key] === 'number') this[key] = BigInt(data[key])
      }
      for (const key of ['atime', 'mtime', 'ctime', 'birthtime']) {
        if (this[key + 'Ms'] != null) this[key + 'Ns'] = this[key + 'Ms'] * 1000000n
      }
    }
  }
  get atime() {
    return new Date(Number(this.atimeMs))
  }
  get ctime() {
    return new Date(Number(this.ctimeMs))
  }
  get birthtime() {
    return new Date(Number(this.birthtimeMs))
  }
  get mtime() {
    return new Date(Number(this.mtimeMs))
  }
}

export function fileSystem(request) {
  function filename(value) {
    if (value instanceof URL) return pathModules.url.fileURLToPath(value)
    if (Buffer.isBuffer(value)) return value.toString()
    if (typeof value !== 'string') throw new TypeError('Expected a path, Buffer or file URL')
    return value
  }
  const watches = fileWatches(request, filename)
  const perform = async (op, file, ...args) => {
    try {
      if (op !== 'stat') await watches.ready()
      return await request('fs', [op, filename(file), ...args]).promise
    } catch (error) {
      error.syscall = op
      error.path = filename(file)
      if (/^E[A-Z0-9_]+$/.test(error.message)) {
        error.code = error.message
        error.message += ": " + op + " '" + error.path + "'"
      }
      if (/denied|Read-only|Outside|Symbolic links/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }
  const encoding = options => typeof options === 'string' ? options : options?.encoding
  const write = method => async (path, value, options) => {
    const bytes = Buffer.from(value, encoding(options))
    if (bytes.length > 1024 * 1024) throw new RangeError('File too large')
    await perform(method, path, bytes.toString('base64'), creationMode(options?.mode))
  }
  const promises = {
    async readFile(path, options) {
      const bytes = Buffer.from(await perform('readFile', path), 'base64')
      return encoding(options) ? bytes.toString(encoding(options)) : bytes
    },
    writeFile: write('writeFile'),
    appendFile: write('appendFile'),
    async readdir(file, options) {
      const data = await perform('readdir', file, !!options?.withFileTypes)
      if (options?.withFileTypes) return data.map(entry => new Dirent(entry))
      return encoding(options) === 'buffer' ? data.map(value => Buffer.from(value)) : data
    },
    async mkdir(path, options) {
      const mode = typeof options === 'number' || typeof options === 'string' ? options : options?.mode
      await perform('mkdir', path, !!options?.recursive, creationMode(mode ?? 0o777))
    },
    async unlink(path) {
      await perform('unlink', path)
    },
    async access(path, mode = 0) {
      await perform('access', path, mode)
    },
    async stat(path, options) {
      return new Stats(await perform('stat', path), options)
    },
    async lstat(path, options) {
      return new Stats(await perform('lstat', path), options)
    },
    async statfs(path, options) {
      return new StatFs(await perform('statfs', path), options?.bigint)
    },
    async link(src, dest) {
      await perform('link', src, filename(dest))
    },
    async symlink(target, path, type) {
      if (type != null && !['dir', 'file', 'junction'].includes(type)) {
        throw Object.assign(new TypeError('Invalid link type'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      await perform('symlink', path, filename(target))
    },
    async readlink(path, options) {
      const data = Buffer.from(await perform('readlink', path))
      return encoding(options) === 'buffer' ? data : data.toString(encoding(options) || 'utf8')
    },
    async chmod(path, mode) {
      await perform('chmod', path, fileMode(mode))
    },
    async lchmod(path, mode) {
      await perform('lchmod', path, fileMode(mode))
    },
    async chown(path, uid, gid) {
      await perform('chown', path, ...ownership(uid, gid))
    },
    async lchown(path, uid, gid) {
      await perform('lchown', path, ...ownership(uid, gid))
    },
    async copyFile(src, dest, mode = 0) {
      await perform('copyFile', src, filename(dest), mode)
    },
    async rename(src, dest) {
      await perform('rename', src, filename(dest))
    },
    async truncate(file, length = 0) {
      await perform('truncate', file, length)
    },
    async utimes(file, atime, mtime) {
      await perform('utimes', file, timestamp(atime), timestamp(mtime))
    },
    async lutimes(file, atime, mtime) {
      await perform('lutimes', file, timestamp(atime), timestamp(mtime))
    },
    async rmdir(file) {
      await perform('rmdir', file)
    },
    async rm(file, options = {}) {
      await perform('rm', file, !!options.recursive, !!options.force)
    },
    async realpath(file, options) {
      const value = await perform('realpath', file)
      return encoding(options) === 'buffer' ? Buffer.from(value) : value
    },
    async mkdtemp(prefix, options) {
      const value = await perform('mkdtemp', prefix)
      return encoding(options) === 'buffer' ? Buffer.from(value) : value
    },
    async cp(src, dest, options = {}) {
      const from = filename(src)
      const to = filename(dest)
      if (from.split('/').includes('..') || to.split('/').includes('..')) throw new Error('Outside authorized directory')
      if (path.resolve(to) === path.resolve(from) || path.resolve(to).startsWith(path.resolve(from) + '/')) {
        throw new Error('Cannot copy into the source')
      }
      if (options.filter && !await options.filter(src, dest)) return
      const stat = await promises.stat(from)
      if (stat.isDirectory()) {
        if (!options.recursive || path.resolve(from) === '/') throw new Error('Cannot copy directory')
        await promises.mkdir(to, { recursive: true })
        for (const entry of await promises.readdir(from)) {
          await promises.cp(path.join(from, entry), path.join(to, entry), options)
        }
      } else {
        const parent = path.dirname(to)
        if (parent !== '.' && parent !== '/') await promises.mkdir(parent, { recursive: true })
        try {
          await promises.copyFile(from, to, options.force === false ? 1 : options.mode)
        } catch (error) {
          if (error.code !== 'EEXIST' || options.force !== false || options.errorOnExist) throw error
        }
      }
    },
  }
  const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4 }
  const fs = {
    ...constants, constants, Dirent, Stats, promises,
    exists(file, callback) {
      promises.access(file).then(() => callback(true), () => callback(false))
    },
  }
  for (const [name, fn] of Object.entries(promises)) {
    fs[name] = (...args) => {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Missing callback')
      if (name === 'chown' || name === 'lchown') ownership(args[1], args[2])
      fn(...args).then(value => callback(null, value), error => callback(error))
    }
  }
  promises.mkdtempDisposable = async prefix => {
    const folder = await promises.mkdtemp(prefix)
    const remove = () => promises.rm(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.asyncDispose]: remove }
  }
  watches.attach(fs)
  fs.Utf8Stream = utf8Stream(fs)
  return fileHandles(attachHostStreams(commonFiles(fs)), request, filename, watches.ready)
}
