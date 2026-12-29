import path from 'path-browserify'
import { EventEmitter } from '@jspm/core/nodelibs/events'
import { Node, Superblock } from '@jsonjoy.com/fs-core'
import { utf8Stream } from './utf8-stream'
import { splitSeconds, Stats, StatFs, umask, volumeStats } from './file-metadata'
import { attachFileStreams } from './file-streams'
import { chdirError, Dirent, directoryListing } from './volumes'
import { installGlob } from './glob'
import { pathModules } from './paths'
import { bindWasiVolume } from './wasi-volume'
import { installHandleState } from './file-handle-state'
import { alternateCall } from './host-sync'

const stores = new WeakMap()
const volumes = new WeakMap()
const lockOwners = new WeakMap()

// 硬链接指向同一节点，关闭后复用的描述符对应新的打开实例。
export async function tryLockExclusive(fs, fd, errno) {
  const store = stores.get(fs)
  const file = Number.isInteger(fd) && store.getFileByFd(fd)
  const owner = file && lockOwners.get(file.node)
  const conflict = owner && owner !== file && store.getFileByFd(owner.fd) === owner
  if (!file || conflict) {
    const code = file ? 'EAGAIN' : 'EBADF'
    throw Object.assign(new Error(code + ': flock failed'), { code, errno: errno[code], syscall: 'flock' })
  }
  lockOwners.set(file.node, file)
}

// 让卷内 open 使用自己的句柄适配器。卷的内部文件系统和 FileHandle 类型不属于 fs/promises 导出。
function volumeHandles(fs, volume) {
  const provider = fs.promises
  const Backing = provider.FileHandle
  const files = new WeakMap()
  class FileHandle extends EventEmitter {
    constructor(owner, fd) {
      super()
      files.set(this, new Backing(owner, fd))
      initializeHandle(this, fd)
    }
    async [Symbol.asyncDispose]() {
      await this.close()
    }
    truncate(length = 0) {
      return files.get(this).truncate(length)
    }
    createReadStream(options = {}) {
      return fs.createReadStream(null, { ...options, fd: this })
    }
    createWriteStream(options = {}) {
      return fs.createWriteStream(null, { ...options, fd: this })
    }
  }
  for (const name of ['read', 'readv', 'readFile', 'write', 'writev', 'stat', 'sync', 'datasync', 'chmod', 'chown', 'utimes']) {
    Object.defineProperty(FileHandle.prototype, name, {
      configurable: true, writable: true,
      value(...args) {
        return files.get(this)[name](...args)
      },
    })
  }
  provider.FileHandle = FileHandle
  const api = { ...provider }
  delete api.fs
  delete api.FileHandle
  Object.defineProperty(fs, 'promises', { get: () => api })
  const readByPath = api.readFile
  api.readFile = async (file, options) => readByPath(file, options)
  attachFileStreams(fs, FileHandle, fd => new FileHandle(volume, fd))
  const initializeHandle = installHandleState(FileHandle, fd => new Promise((resolve, reject) => {
    volume.close(fd, error => error ? reject(error) : resolve())
  }))
}

// 与卷同生命周期，模块加载器由底层事件获知文件、链接和目录的变化。
export function onVolumeChange(fs, listener) {
  stores.get(fs).changes.listen(listener)
}

export function memoryTree(fs) {
  return stores.get(fs)
}

// 套接字跟随卷内的节点，重命名或硬链接不会改变监听者，删除后复用同一编号也不会接错。
export function socketNode(fs, file, create = false) {
  if (create) {
    const volume = volumes.get(fs)
    if (volume.mounted?.(file)) volume.mkdirSync(path.dirname(file), { recursive: true })
    volume.writeFileSync(file, '', { flag: 'wx', mode: 0o777 })
  }
  const node = stores.get(fs).getResolvedLinkOrThrow(file, create ? 'listen' : 'connect').getNode()
  if (create) node.mode = 0o140000 | node.perm
  return node
}

// 磁盘目录里的会话套接字没有可保存的文件内容，关闭时也不能删除磁盘上的同名普通文件。
export function isVolumeSocket(fs, file) {
  const node = stores.get(fs).getResolvedLink(file)?.getNode()
  return node && (node.mode & 0o170000) === 0o140000
}

export function removeSocket(fs, file) {
  volumes.get(fs).unlinkSync(file)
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

// 内存卷与宿主目录共用公开目录项和递归遍历顺序。
function directoryEntries(fs) {
  const list = fs.readdirSync
  function readdir(file, options, promise = false) {
    if (!options?.withFileTypes && !options?.recursive) return list(file, options)
    const base = file instanceof URL ? pathModules.url.fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file
    const walk = directoryListing(base, options, promise, file)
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
  fs.Dirent = Dirent
}

export function memoryVolume(heapBytes = 0, owner, request) {
  const { Volume, createFsFromVolume } = require('memfs')
  let cwd = '/'
  process.cwd = () => cwd
  request.commandDirectory = value => { cwd = value }
  // 默认卷独立于宿主。显式选择应用身份时，目录遍历和节点自身的权限检查使用同一组有效 ID。
  const ids = owner && { getuid: () => owner.euid, getgid: () => owner.egid }
  const checks = {}
  if (owner) {
    for (const name of ['canRead', 'canWrite', 'canExecute']) {
      checks[name] = function (uid = owner.euid, gid = owner.egid) {
        return Node.prototype[name].call(this, uid, gid)
      }
    }
  }
  class MemoryStore extends Superblock {
    createNode(mode) {
      const node = super.createNode(mode & ~(umask() & 0o777))
      return owner ? Object.assign(node, checks) : node
    }
  }
  const store = new MemoryStore({ process: {
    ...ids,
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
  volume.mounted = request.volume
  bindWasiVolume(store)
  const fs = createFsFromVolume(volume)
  stores.set(fs, store)
  volumes.set(fs, volume)
  volumeHandles(fs, volume)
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
    // 保留空路径交给 statSync 拒绝，不能被 resolve 解释成当前目录。
    const next = folder === '' ? '' : path.resolve(cwd, folder)
    try {
      if (!fs.statSync(next).isDirectory()) throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' })
      cwd = fs.realpathSync(next)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      throw chdirError(error, cwd, folder)
    }
  }
  // 真实挂载点需要等待宿主校验。工作目录继续使用虚拟路径，供 fs 和数据库解析后续相对路径。
  if (request.volume) {
    const local = process.chdir
    alternateCall(local, async folder => {
      const next = folder === '' ? '' : path.resolve(cwd, folder)
      const disk = request.volume(next)
      if (!disk) return local(folder)
      try {
        const info = await disk.fs.promises.stat(next)
        if (!info.isDirectory()) throw Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' })
        await disk.fs.promises.access(next, fs.constants.X_OK)
        cwd = next
      } catch (error) {
        throw chdirError(error, cwd, folder)
      }
    })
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
