import path from 'path-browserify'
import { utf8Stream } from './utf8-stream'

export class StatFs {
  constructor(values, bigint) {
    for (const [name, value] of Object.entries(values)) this[name] = bigint ? BigInt(value) : Number(value)
  }
}

function maskPermissions() {
  let mask = 0o022
  return value => {
    const previous = mask
    if (value === undefined) return previous
    if (typeof value === 'string') {
      if (!/^[0-7]+$/.test(value)) throw Object.assign(new TypeError('Invalid octal mask'), { code: 'ERR_INVALID_ARG_VALUE' })
      value = Number.parseInt(value, 8)
    }
    if (typeof value !== 'number') throw Object.assign(new TypeError('Invalid mask'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw Object.assign(new RangeError('Mask out of range'), { code: 'ERR_OUT_OF_RANGE' })
    }
    mask = value
    return previous
  }
}

export function memoryVolume(heapBytes = 64 * 1024 * 1024) {
  const { Superblock } = require('@jsonjoy.com/fs-core')
  const { Volume, createFsFromVolume } = require('memfs')
  let cwd = '/'
  const umask = maskPermissions()
  process.cwd = () => cwd
  process.umask = umask
  class MemoryStore extends Superblock {
    createNode(mode) {
      return super.createNode(mode & ~(umask() & 0o777))
    }
  }
  const store = new MemoryStore({ process })
  const fs = createFsFromVolume(new Volume(store))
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
