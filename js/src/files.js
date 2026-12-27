import path from 'path-browserify'
import { canonical } from './resolver'
import { installFileBlobs } from './blob'
import { chdirError, commonFiles, directoryListing } from './volumes'
import { installDirectories } from './directory'
import { memoryVolume } from './memory-volume'
import { pathModules } from './paths'
import { fileHandles } from './file-handles'
import { fileViews } from './file-views'
import { creationMode, fileMode, fileStats, ownership, Stats, StatFs, timestamp } from './file-metadata'
import { fileWatches, installStatWatch } from './file-watch'
import { installVolumeWatch } from './watch-api'
import { utf8Stream } from './utf8-stream'
import { hostOperation } from './host-sync'
import { invalidArgumentType } from './platform-operations'
import { installFileApi } from './file-api'

// exists 的回调只接收布尔值，不使用普通的 error-first 回调约定。
function installFilePromises(fs, memory = false) {
  if (memory) {
    installVolumeWatch(fs, rawPath)
    installStatWatch(fs, rawPath, async (file, bigint) => fs.statSync(file, { bigint }))
  }
  const custom = Symbol.for('nodejs.util.promisify.custom')
  fs.exists = function exists(file, callback) {
    if (typeof callback !== 'function') invalidArgumentType('cb', 'of type function', callback)
    try {
      fs.access(rawPath(file), fs.constants.F_OK, error => callback(!error))
    } catch {
      return callback(false)
    }
  }
  Object.defineProperty(fs.exists, custom, {
    value: function exists(file) {
      return new Promise(resolve => fs.exists(file, resolve))
    },
  })
  installDirectories(fs, rawPath, memory)
  const open = fs.opendir
  fs.promises.opendir = function opendir(folder, options, callback) {
    return new Promise((resolve, reject) => {
      open(folder, options, (error, directory) => error ? reject(error) : resolve(directory))
    })
  }
  Object.defineProperty(fs.promises.opendir, custom, { value: fs.promises.opendir, configurable: true })
  return installFileApi(fs, memory)
}

export function rawPath(value) {
  if (value instanceof URL) value = pathModules.url.fileURLToPath(value)
  if (value instanceof Uint8Array) value = Buffer.from(value).toString()
  if (typeof value !== 'string') {
    throw Object.assign(new TypeError('Expected a path, Buffer or file URL'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (value.includes('\0')) throw Object.assign(new TypeError('Null byte in path'), { code: 'ERR_INVALID_ARG_VALUE' })
  return value
}

export function memoryFiles(sources, heapBytes, links = {}, wasmFiles = [], owner, request) {
  // 仅选择内存模式时创建虚拟卷，不调用宿主文件端口。
  const fs = memoryVolume(heapBytes, owner, request)
  installFileBlobs(fs, value => {
    const file = rawPath(value)
    if (!file) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT', path: file })
    return path.resolve(process.cwd(), file)
  }, true)
  const paths = new Set()
  for (const [name, source] of Object.entries(sources)) {
    const file = canonical(name)
    if (paths.has(file)) throw new Error('Duplicate module ' + file)
    paths.add(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  for (const name of wasmFiles) {
    const file = canonical(name)
    if (paths.has(file)) throw new Error('Duplicate module ' + file)
    paths.add(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }
  for (const [alias, destination] of Object.entries(links)) {
    const file = canonical(alias)
    const target = canonical(destination)
    if (!paths.has(target) && !fs.existsSync(target)) continue
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.symlinkSync(target, file)
  }
  return installFilePromises(fs, true)
}

const modeTypes = new Map([
  [0o100000, 1], [0o040000, 2], [0o120000, 3], [0o010000, 4],
  [0o140000, 5], [0o020000, 6], [0o060000, 7],
])

function direntType(data) {
  if (data.mode !== undefined) return modeTypes.get(Number(data.mode) & 0o170000) ?? 0
  return data.directory ? 2 : data.link ? 3 : 1
}

class Dirent {
  #type
  constructor(name, type, parentPath) {
    this.#type = type
    this.name = name
    this.parentPath = parentPath
  }
  isDirectory() {
    return this.#type === 2
  }
  isFile() {
    return this.#type === 1
  }
  isSymbolicLink() {
    return this.#type === 3
  }
  isFIFO() {
    return this.#type === 4
  }
  isSocket() {
    return this.#type === 5
  }
  isCharacterDevice() {
    return this.#type === 6
  }
  isBlockDevice() {
    return this.#type === 7
  }
}

export function fileSystem(request, root, mounted = false) {
  const views = request.fileViews = fileViews()
  let cwd = '/'
  process.cwd = () => cwd
  if (!mounted) request.commandDirectory = value => { cwd = value }
  // 只剥离完整的授权根前缀，余下的路径仍由宿主解析与授权。模块和逻辑工作目录保持原来的命名。
  function virtual(name) {
    if (!root) return name
    if (name === root) return '/'
    return name.startsWith(root + '/') ? name.slice(root.length) : name
  }
  if (root) request.virtualPath = virtual
  function createdPath(input, file) {
    if (mounted) return path.join(root, file)
    return rawPath(input).startsWith('/') ? file : pathModules.path.relative(cwd, file)
  }
  function filename(value) {
    const name = virtual(rawPath(value))
    if (!name) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT', path: name })
    const parts = (name.startsWith('/') ? name : cwd + '/' + name).split('/')
    const result = []
    for (const part of parts) {
      if (!part || part === '.') continue
      if (part !== '..') result.push(part)
      else if (result.length) result.pop()
      // 越过虚拟根的路径交给宿主拒绝，不把它折叠为另一个合法路径。
      else return '/' + parts.join('/')
    }
    return '/' + result.join('/') + (result.length && name.endsWith('/') ? '/' : '')
  }
  const watches = fileWatches(request, filename, async (file, bigint) =>
    fileStats(await perform('watchFile', file), { bigint }))
  const perform = async (op, file, ...args) => {
    const polling = op === 'watchFile'
    if (polling) op = 'stat'
    const target = filename(file)
    try {
      if (request.beforeFile) await request.beforeFile()
      if (op !== 'stat') await watches.ready()
      const local = views.lookup(op, target, args)
      if (local !== undefined) return local
      const task = request('fs', [op, target, ...args])
      if (polling) task.unref()
      const result = await task.promise
      return op === 'readdir' ? views.list(target, result, args[0]) : result
    } catch (error) {
      error.syscall = op
      error.path = rawPath(file)
      if (/^E[A-Z0-9_]+$/.test(error.message)) {
        error.code = error.message
        error.message += ": " + op + " '" + error.path + "'"
      } else if (/denied|Read-only|Outside|Symbolic links/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }
  const encoding = options => typeof options === 'string' ? options : options?.encoding
  const write = method => async (path, value, options) => {
    const bytes = Buffer.from(value, encoding(options))
    if (options?.flag != null || options?.flush) {
      const flags = options.flag ?? (method === 'appendFile' ? 'a' : 'w')
      const handle = await promises.open(path, flags, options.mode)
      try {
        await handle.writeFile(bytes)
        if (options.flush) await handle.sync()
      } finally {
        await handle.close()
      }
      return
    }
    await perform(method, path, bytes.toString('base64'), creationMode(options?.mode))
  }
  const promises = {
    async readFile(path, options) {
      if (options?.flag != null && options.flag !== 'r') {
        const handle = await promises.open(path, options.flag)
        try {
          return await handle.readFile(options)
        } finally {
          await handle.close()
        }
      }
      const value = await perform('readFile', path)
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64')
      return encoding(options) ? bytes.toString(encoding(options)) : bytes
    },
    writeFile: write('writeFile'),
    appendFile: write('appendFile'),
    async readdir(file, options, promise = true) {
      const walk = directoryListing(rawPath(file), options, promise)
      let step = walk.next()
      while (!step.done) {
        const types = !!(options?.withFileTypes || options?.recursive)
        const rows = await perform('readdir', step.value, types)
        step = walk.next(rows.map(row => types ? new Dirent(row.name, direntType(row), step.value) : { name: row }))
      }
      return step.value
    },
    async mkdir(path, options) {
      const mode = typeof options === 'number' || typeof options === 'string' ? options : options?.mode
      const first = await perform('mkdir', path, !!options?.recursive, creationMode(mode ?? 0o777))
      if (first != null) return createdPath(path, first)
    },
    async unlink(path) {
      await perform('unlink', path)
    },
    async access(path, mode = 0) {
      await perform('access', path, mode)
    },
    async stat(path, options = undefined) {
      try {
        return fileStats(await perform('stat', path), options)
      } catch (error) {
        if (error.code !== 'ENOENT' || options?.throwIfNoEntry !== false) throw error
      }
    },
    async lstat(path, options = undefined) {
      return fileStats(await perform('lstat', path), options)
    },
    async statfs(path, options = undefined) {
      return new StatFs(await perform('statfs', path), options?.bigint)
    },
    async link(src, dest) {
      await perform('link', src, filename(dest))
    },
    async symlink(target, path, type) {
      if (type != null && !['dir', 'file', 'junction'].includes(type)) {
        throw Object.assign(new TypeError('Invalid link type'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      await perform('symlink', path, virtual(rawPath(target)))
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
    async copyFile(src, dest, mode) {
      await perform('copyFile', src, filename(dest), mode ?? 0)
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
    async rmdir(file, options) {
      if (options?.recursive) {
        const stat = await promises.lstat(file)
        if (stat.isDirectory()) return promises.rm(file, options)
      }
      await perform('rmdir', file)
    },
    async rm(file, options) {
      await perform('rm', file, !!options?.recursive, !!options?.force)
    },
    async realpath(file, options) {
      const relative = await perform('realpath', file)
      const value = root ? (relative === '/' ? root : root + relative) : relative
      return encoding(options) === 'buffer' ? Buffer.from(value) : value
    },
    async mkdtemp(prefix, options) {
      const value = await perform('mkdtemp', rawPath(prefix) || './')
      const result = createdPath(prefix, value)
      return encoding(options) === 'buffer' ? Buffer.from(result) : result
    },
    async cp(src, dest, options, sync = false, ancestors = new Set()) {
      options ??= {}
      const from = filename(src)
      const to = filename(dest)
      const fail = code => {
        throw Object.assign(new Error(code + ': ' + from + ' -> ' + to), { code, path: src, dest, syscall: 'cp' })
      }
      if (options.dereference && options.verbatimSymlinks) fail('ERR_INCOMPATIBLE_OPTION_PAIR')
      if (from.split('/').includes('..') || to.split('/').includes('..')) fail('EACCES')
      if (options.filter && !await options.filter(src, dest)) return
      const entry = await promises.lstat(from)
      const stat = options.dereference && entry.isSymbolicLink() ? await promises.stat(from) : entry
      let target
      try {
        target = await promises.lstat(to)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (target && target.dev === stat.dev && target.ino === stat.ino) fail('ERR_FS_CP_EINVAL')
      if (target && target.isDirectory() !== stat.isDirectory()) {
        fail(stat.isDirectory() ? 'ERR_FS_CP_DIR_TO_NON_DIR' : 'ERR_FS_CP_NON_DIR_TO_DIR')
      }
      if (sync && entry.isSymbolicLink() && options.dereference && !options.recursive) fail('ERR_FS_EISDIR')
      if (stat.isDirectory()) {
        if (!options.recursive) fail('ERR_FS_EISDIR')
        const source = await promises.realpath(from)
        if (source === '/' || path.resolve(to).startsWith(source + '/')) fail('ERR_FS_CP_EINVAL')
        if (ancestors.has(source)) fail('ELOOP')
        const parents = new Set(ancestors).add(source)
        let existing = path.dirname(to)
        while (existing !== '/') {
          try {
            const real = await promises.realpath(existing)
            if (real === source || real.startsWith(source + '/')) fail('ERR_FS_CP_EINVAL')
            break
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
            existing = path.dirname(existing)
          }
        }
        await promises.mkdir(to, { recursive: true })
        for (const child of await promises.readdir(from)) {
          await promises.cp(path.join(rawPath(src), child), path.join(rawPath(dest), child), options, sync, parents)
        }
      } else {
        if (target && options.force === false) {
          if (options.errorOnExist) fail('ERR_FS_CP_EEXIST')
          return
        }
        const parent = path.dirname(to)
        if (parent !== '.' && parent !== '/') await promises.mkdir(parent, { recursive: true })
        if (stat.isSymbolicLink()) {
          const link = await promises.readlink(from)
          if (target) await promises.unlink(to)
          await promises.symlink(options.verbatimSymlinks ? link : path.resolve(path.dirname(from), link), to)
        } else {
          if (target?.isSymbolicLink()) await promises.unlink(to)
          await promises.copyFile(from, to, options.mode)
          if (options.preserveTimestamps) await promises.utimes(to, stat.atime, stat.mtime)
        }
      }
    },
  }
  const access = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 }
  const constants = { ...access, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4 }
  const fs = { ...access, constants, Dirent, Stats, promises }
  for (const [name, fn] of Object.entries(promises)) {
    fs[name] = (...args) => {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Missing callback')
      if (name === 'chown' || name === 'lchown') ownership(args[1], args[2])
      const task = name === 'readdir' ? fn(args[0], args[1], false) : fn(...args)
      task.then(value => callback(null, value), error => callback(error))
    }
  }
  promises.mkdtempDisposable = async (prefix, options) => {
    const folder = await promises.mkdtemp(prefix, options)
    const remove = () => promises.rm(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.asyncDispose]: remove }
  }
  watches.attach(fs)
  process.chdir = hostOperation('chdir', async folder => {
    if (typeof folder !== 'string') throw Object.assign(new TypeError('Expected a directory'), { code: 'ERR_INVALID_ARG_TYPE' })
    try {
      const target = filename(folder)
      const stat = await promises.stat(target)
      if (!stat.isDirectory()) throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' })
      await promises.access(target, fs.constants.X_OK)
      cwd = path.resolve('/', target)
    } catch (error) {
      throw chdirError(error, cwd, folder)
    }
  })
  fs.Utf8Stream = utf8Stream(fs, true)
  installFileBlobs(fs, filename)
  return installFilePromises(fileHandles(commonFiles(fs), request, filename, watches.ready))
}
