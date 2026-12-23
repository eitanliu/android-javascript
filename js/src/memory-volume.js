import path from 'path-browserify'
import { Superblock } from '@jsonjoy.com/fs-core'
import { utf8Stream } from './utf8-stream'
import { StatFs, umask } from './file-metadata'

export function memoryVolume(heapBytes = 64 * 1024 * 1024) {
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
  const fs = createFsFromVolume(new Volume(store))
  fs.createReadStream = (...args) => new fs.ReadStream(...args)
  fs.createWriteStream = (...args) => new fs.WriteStream(...args)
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
  // 统计独立 inode，硬链接不重复占用数据块。容量是会话堆上限，实际还要与脚本共享。
  fs.statfsSync = (file, options = {}) => {
    fs.statSync(file)
    const nodes = Object.values(store.inodes)
    const bsize = 4096
    const blocks = Math.floor(heapBytes / bsize)
    const used = nodes.reduce((total, node) => total + Math.ceil(node.getSize() / bsize), 0)
    const bfree = Math.max(0, blocks - used)
    const files = 0xffffffff
    return new StatFs({
      type: 0x858458f6, bsize, frsize: bsize, blocks, bfree, bavail: bfree, files, ffree: files - nodes.length,
    }, options.bigint)
  }
  fs.promises.statfs = async (file, options) => fs.statfsSync(file, options)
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
