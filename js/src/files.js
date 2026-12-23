import path from 'path-browserify'
import { canonical } from './resolver'
import { commonFiles, attachHostStreams } from './volumes'
import { memoryVolume } from './memory-volume'
import { pathModules } from './paths'
import { fileHandles } from './file-handles'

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
    return !this.directory && !this.link
  }
  isSymbolicLink() {
    return !!this.link
  }
}

class Stats extends Dirent {
  get atime() {
    return new Date(this.atimeMs)
  }
  get birthtime() {
    return new Date(this.birthtimeMs)
  }
  get mtime() {
    return new Date(this.mtimeMs)
  }
}

export function fileSystem(request) {
  function filename(value) {
    if (value instanceof URL) return pathModules.url.fileURLToPath(value)
    if (Buffer.isBuffer(value)) return value.toString()
    if (typeof value !== 'string') throw new TypeError('Expected a path, Buffer or file URL')
    return value
  }
  const perform = async (op, file, ...args) => {
    try {
      return await request('fs', [op, filename(file), ...args]).promise
    } catch (error) {
      error.syscall = op
      error.path = filename(file)
      if (/^E[A-Z]+$/.test(error.message)) error.code = error.message
      if (/denied|Read-only|Outside|Symbolic links/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }
  const encoding = options => typeof options === 'string' ? options : options?.encoding
  const write = method => async (path, value, options) => {
    const bytes = Buffer.from(value, encoding(options))
    if (bytes.length > 1024 * 1024) throw new RangeError('File too large')
    await perform(method, path, bytes.toString('base64'))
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
      await perform('mkdir', path, !!options?.recursive)
    },
    async unlink(path) {
      await perform('unlink', path)
    },
    async access(path, mode = 0) {
      await perform('access', path, mode)
    },
    async stat(path) {
      return new Stats(await perform('stat', path))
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
      const times = [atime, mtime].map(time => time instanceof Date ? time.getTime() : Math.trunc(Number(time) * 1000))
      if (!times.every(Number.isSafeInteger)) throw new RangeError('Invalid time')
      await perform('utimes', file, ...times)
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
  promises.lstat = promises.stat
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
      fn(...args).then(value => callback(null, value), error => callback(error))
    }
  }
  promises.mkdtempDisposable = async prefix => {
    const folder = await promises.mkdtemp(prefix)
    const remove = () => promises.rm(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.asyncDispose]: remove }
  }
  return fileHandles(attachHostStreams(commonFiles(fs)), request, filename)
}
