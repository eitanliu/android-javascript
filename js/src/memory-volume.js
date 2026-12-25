import path from 'path-browserify'
import { Superblock } from '@jsonjoy.com/fs-core'
import { utf8Stream } from './utf8-stream'
import { splitSeconds, Stats, StatFs, umask, volumeStats } from './file-metadata'
import { attachFileStreams } from './file-streams'
import { directoryListing } from './volumes'
import { installGlob } from './glob'
import { pathModules } from './paths'

const volumeChanges = new WeakMap()

// 与卷同生命周期，模块加载器由底层事件获知文件、链接和目录的变化。
export function onVolumeChange(fs, listener) {
  volumeChanges.get(fs).listen(listener)
}

// 内存卷使用 Date 存储时间。只给本次设置的日期对象保留精度，后续写入替换日期时自动失效。
function preciseTimes(fs, store) {
  const fields = new WeakMap()
  const { futimes, utimes } = store
  function remember(node, access, modified) {
    fields.set(node.atime, splitSeconds(access))
    fields.set(node.mtime, splitSeconds(modified))
  }
  store.futimes = (fd, access, modified) => {
    futimes(fd, access, modified)
    remember(store.getFileByFdOrThrow(fd, 'futimes').node, access, modified)
  }
  store.utimes = (file, access, modified, follow = true) => {
    utimes(file, access, modified, follow)
    const link = follow ? store.getResolvedLinkOrThrow(file, 'utimes') : store.getLinkOrThrow(file, 'lutimes')
    remember(link.getNode(), access, modified)
  }
  const build = fs.Stats.build
  fs.Stats.build = (node, bigint) => {
    const stat = build(node, bigint)
    for (const name of ['atime', 'mtime']) {
      const exact = fields.get(node[name])
      if (!exact) continue
      const [seconds, nanos] = exact
      if (bigint) {
        const value = BigInt(seconds) * 1000000000n + BigInt(nanos)
        stat[name + 'Ns'] = value
        stat[name + 'Ms'] = value / 1000000n
      } else stat[name + 'Ms'] = seconds * 1000 + nanos / 1e6
      delete stat[name]
    }
    return volumeStats(stat, bigint)
  }
}

// 保留内存卷自己的目录遍历和并发检查。额外读取的子目录在原目录读完后依次交付。
function directoryEntries(fs) {
  const list = fs.readdirSync
  function readdir(file, options, promise = false) {
    if (!options?.withFileTypes && !options?.recursive) return list(file, options)
    const base = file instanceof URL ? pathModules.url.fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file
    const walk = directoryListing(base, options, promise)
    let step = walk.next()
    while (!step.done) step = walk.next(list(step.value, { withFileTypes: true }))
    return step.value
  }
  fs.readdirSync = readdir
  fs.promises.readdir = async (file, options) => readdir(file, options, true)
  fs.readdir = (file, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') throw Object.assign(new TypeError('Missing callback'), { code: 'ERR_INVALID_ARG_TYPE' })
    Promise.resolve().then(() => readdir(file, options)).then(entries => callback(null, entries), callback)
  }
  const queues = new WeakMap()
  const { read, readSync } = fs.Dir.prototype
  const modes = [0, 0o100000, 0o040000, 0o120000, 0o010000, 0o140000, 0o020000, 0o060000]
  function queue(dir) {
    if (!queues.has(dir)) queues.set(dir, [])
    return queues.get(dir)
  }
  function next(dir, value) {
    return value ?? queues.get(dir)?.shift() ?? null
  }
  Object.assign(fs.Dir.prototype, {
    processReadResult(folder, items) {
      const entries = queue(this)
      for (let i = 0; i < items.length; i += 2) {
        const name = items[i]
        const mode = modes[items[i + 1]] || fs.lstatSync(path.join(String(folder), String(name))).mode
        entries.push(Object.assign(new fs.Dirent(), { name, mode, parentPath: folder, path: folder }))
      }
    },
    readSyncRecursive(entry) {
      const folder = path.join(String(entry.parentPath), String(entry.name))
      const entries = queue(this)
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) entries.push(item)
    },
    readSync() {
      return next(this, readSync.call(this))
    },
    read(callback) {
      if (arguments.length === 0) return read.call(this).then(value => next(this, value))
      if (typeof callback !== 'function') return read.call(this, callback)
      return read.call(this, (error, value) => error ? callback(error) : callback(null, next(this, value)))
    },
  })
  for (const name of ['processReadResult', 'readSyncRecursive']) {
    Object.defineProperty(fs.Dir.prototype, name, { enumerable: false })
  }
  // 目录枚举仍由内存卷创建条目。调用方手动构造的条目使用同一个原型和类型判断。
  fs.Dirent = new Proxy(fs.Dirent, {
    construct(Type, [name, type, parentPath], target) {
      const entry = Reflect.construct(Type, [], target)
      entry.name = name
      entry.parentPath = parentPath
      entry.mode = modes[type] ?? 0
      delete entry.path
      return entry
    },
  })
  fs.Dirent.prototype.constructor = fs.Dirent
}

export function memoryVolume(heapBytes = 0) {
  const { Volume, createFsFromVolume } = require('memfs')
  let cwd = '/'
  process.cwd = () => cwd
  class MemoryStore extends Superblock {
    createNode(mode) {
      return super.createNode(mode & ~(umask() & 0o777))
    }
  }
  // 内存卷使用独立的文件身份，不能继承宿主应用获准查询的用户或组。
  const store = new MemoryStore({ process: {
    cwd: () => cwd, env: process.env, platform: process.platform, emitWarning: process.emitWarning.bind(process),
  } })
  // 在真正执行 mkdir 的同一轮查找首个缺失父目录，避免并发创建时提前计算回调结果。
  const mkdirp = store.mkdirp
  store.mkdirp = (filename, mode) => {
    let first = filename
    let parent = path.dirname(first)
    while (parent !== first && !store.getResolvedLink(parent)) {
      first = parent
      parent = path.dirname(first)
    }
    if (mkdirp(filename, mode) !== undefined) return first
  }
  const volume = new Volume(store)
  const fs = createFsFromVolume(volume)
  volumeChanges.set(fs, store.changes)
  const { FileHandle } = fs.promises
  const readByPath = fs.promises.readFile
  fs.promises.readFile = async (file, options) => readByPath(file, options)
  attachFileStreams(fs, FileHandle, fd => new FileHandle(volume, fd))
  for (const key of ['ReadStream', 'WriteStream']) {
    Object.defineProperty(volume, key, { configurable: true, get: () => fs[key] })
  }
  preciseTimes(fs, store)
  fs.Stats = Stats
  directoryEntries(fs)
  installGlob(fs, true)
  store.fromNestedJSON({
    '/dev': { stdin: '', stdout: '', stderr: '' },
    '/usr/bin': {},
    '/home': {},
    '/tmp': {},
  })
  process.chdir = folder => {
    const next = path.resolve(cwd, folder)
    if (!fs.statSync(next).isDirectory()) {
      throw Object.assign(new Error('ENOTDIR: ' + folder), { code: 'ENOTDIR', path: cwd, dest: folder })
    }
    cwd = fs.realpathSync(next)
  }
  // 统计独立 inode，硬链接不重复计数。系统自动选择堆大小时，无法查询未分配空间。
  fs.statfsSync = (file, options = {}) => {
    fs.statSync(file)
    const nodes = Object.values(store.inodes)
    const bsize = 4096
    const used = nodes.reduce((total, node) => total + Math.ceil(node.getSize() / bsize), 0)
    const blocks = heapBytes ? Math.floor(heapBytes / bsize) : used
    const bfree = Math.max(0, blocks - used)
    const files = 0xffffffff
    return new StatFs({
      type: 0x858458f6, bsize, frsize: bsize, blocks, bfree, bavail: bfree, files, ffree: files - nodes.length,
    }, options.bigint)
  }
  fs.promises.statfs = async (file, options = undefined) => fs.statfsSync(file, options)
  fs.statfs = (file, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = undefined
    }
    if (typeof callback !== 'function') throw Object.assign(new TypeError('Expected a callback'), { code: 'ERR_INVALID_ARG_TYPE' })
    fs.promises.statfs(file, options).then(result => callback(null, result), callback)
  }
  fs.Utf8Stream = utf8Stream(fs)
  fs.mkdtempDisposableSync = (prefix, options) => {
    const folder = fs.mkdtempSync(prefix, options)
    const remove = () => fs.rmSync(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.dispose]: remove }
  }
  fs.promises.mkdtempDisposable = async (prefix, options) => {
    const folder = await fs.promises.mkdtemp(prefix, options)
    const remove = () => fs.promises.rm(folder, { recursive: true, force: true })
    return { path: folder, remove, [Symbol.asyncDispose]: remove }
  }
  return fs
}
