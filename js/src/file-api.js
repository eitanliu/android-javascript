import { invalidArgumentType } from './platform-operations'
import { fileInteger, fileMode, ownership } from './file-metadata'
import { pathModules } from './paths'
import { constructorNames } from './properties'

// 同步入口与回调入口共用参数槽。回调版多出最后一个回调，带默认形参的入口只公开默认值之前的长度。
const signatures = {
  access: 2, appendFile: 3, chmod: 2, chown: 3, close: 1, copyFile: 3, cp: 3,
  fchmod: 2, fchown: 3, fdatasync: 1, fstat: 2, fsync: 1, ftruncate: 2, futimes: 3,
  glob: 2, lchmod: 2, lchown: 3, link: 2, lstat: 2, lutimes: 3, mkdir: 2, mkdtemp: 2,
  open: 3, opendir: 2, read: 5, readdir: 2, readFile: 2, readlink: 2, readv: 3,
  realpath: 2, rename: 2, rm: 2, rmdir: 2, stat: 2, statfs: 2, symlink: 3,
  truncate: 2, unlink: 1, utimes: 3, write: 5, writeFile: 3, writev: 3,
}
const defaults = new Set(['close', 'fstat', 'ftruncate', 'stat', 'lstat', 'statfs'])
const descriptors = new Set(['close', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync', 'ftruncate',
  'futimes', 'read', 'readv', 'write', 'writev'])
const dual = new Set(['appendFile', 'readFile', 'writeFile', 'truncate'])
const secondPath = new Set(['link', 'symlink', 'rename', 'copyFile', 'cp'])

function signature(fn, name, length) {
  Object.defineProperties(fn, { name: { value: name }, length: { value: length } })
  return fn
}

export function validateDescriptor(fd) {
  fileInteger('fd', fd, 0, 0x7fffffff)
}

// 原生 opendirSync 的绑定只附带系统调用名，异步打开失败还包含传入的路径。
export function directoryError(error, sync = false) {
  if (error.syscall !== 'readdir' && error.syscall !== 'opendir') return error
  error.syscall = 'opendir'
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    if (sync) delete error.path
    const detail = error.code === 'ENOENT' ? 'no such file or directory' : 'not a directory'
    error.message = error.code + ': ' + detail + ', opendir' + (sync ? '' : " '" + error.path + "'")
  }
  return error
}

function validatePath(value, label = 'path') {
  if (value instanceof URL) value = pathModules.url.fileURLToPath(value)
  if (typeof value !== 'string' && !ArrayBuffer.isView(value)) {
    invalidArgumentType(label, 'of type string or an instance of Buffer or URL', value)
  }
  if (typeof value === 'string' ? value.includes('\0') : Buffer.from(value.buffer, value.byteOffset, value.byteLength).includes(0)) {
    throw Object.assign(new TypeError('Path must not contain null bytes'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
}

function validateOptions(name, args) {
  const options = args[1]
  if (name === 'open') {
    if (typeof options === 'number' && (options | 0) !== options) {
      throw Object.assign(new RangeError('Flags out of range'), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (args[2] != null) fileMode(args[2])
  }
  if (name === 'readFile' || name === 'writeFile' || name === 'appendFile') {
    const config = name === 'readFile' ? options : args[2]
    const encoding = typeof config === 'string' ? config : config?.encoding
    if (encoding && encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
      throw Object.assign(new TypeError('Unknown encoding: ' + encoding), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  }
  if (name === 'access' && options != null) {
    if (typeof options !== 'number') invalidArgumentType('mode', 'of type number', options)
    if (!Number.isInteger(options) || options < 0 || options > 7) {
      throw Object.assign(new RangeError('mode is out of range: >= 0 && <= 7'), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  if (name === 'copyFile' && args[2] != null && (args[2] | 0) !== args[2]) {
    throw Object.assign(new TypeError('mode must be int32 or null/undefined'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (name === 'mkdir' || name === 'rm' || name === 'rmdir' || name === 'readdir') {
    if (options?.recursive !== undefined && typeof options.recursive !== 'boolean') {
      invalidArgumentType('options.recursive', 'of type boolean', options.recursive)
    }
    if (name === 'rm' && options?.force !== undefined && typeof options.force !== 'boolean') {
      invalidArgumentType('options.force', 'of type boolean', options.force)
    }
  }
  if (name === 'opendir' && options?.bufferSize !== undefined) {
    const size = options.bufferSize
    if (typeof size !== 'number') invalidArgumentType('options.bufferSize', 'of type number', size)
    if (!Number.isInteger(size) || size <= 0 || size > 0xffffffff) {
      throw Object.assign(new RangeError('Invalid directory buffer size'), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
}

export function validateFileCall(name, args, callback = false) {
  const first = args[0]
  // 这两个入口先校验权限或身份参数，再检查回调，最后由文件描述符入口验证 fd。
  if (name === 'fchmod' || name === 'fchown') {
    if (name === 'fchmod') fileMode(args[1])
    else ownership(args[1], args[2])
    const fn = args[signatures[name]]
    if (callback && typeof fn !== 'function') invalidArgumentType('cb', 'of type function', fn)
    return validateDescriptor(first)
  }
  if (descriptors.has(name) || (dual.has(name) && typeof first === 'number')) validateDescriptor(first)
  else if (name !== 'glob') validatePath(first, name === 'rename' ? 'oldPath' : 'path')
  if (secondPath.has(name)) validatePath(args[1], name === 'rename' ? 'newPath' : 'path')
  if (name.endsWith('chown')) ownership(args[1], args[2])
  if (name.endsWith('chmod')) fileMode(args[1])
  if (name === 'readv' || name === 'writev') {
    if (!Array.isArray(args[1]) || !args[1].every(ArrayBuffer.isView)) {
      invalidArgumentType('buffers', 'an ArrayBufferView[]', args[1])
    }
  }
  if (name === 'write' && typeof args[1] !== 'string' && !ArrayBuffer.isView(args[1])) {
    invalidArgumentType('buffer', 'of type string or an instance of Buffer, TypedArray, or DataView', args[1])
  }
  validateOptions(name, args)
}

function defaultClose(error) {
  if (error) throw error
}

function callbackApi(name, slots, original) {
  if (name === 'opendir') return signature(original, name, slots + 1)
  return signature(function (...args) {
    if (name === 'fchmod' || name === 'fchown') {
      validateFileCall(name, args, true)
      return original(...args.slice(0, slots + 1))
    }
    let callback
    if (name === 'close' && args[1] === undefined) {
      args.length = 1
      callback = defaultClose
    } else {
      callback = args.pop()
      if (typeof callback !== 'function') invalidArgumentType('cb', 'of type function', callback)
    }
    if (args.length > slots) args.length = slots
    validateFileCall(name, args)
    if (name === 'read' && args[1] == null) args[1] = {}
    // access 与没有新建目录路径的 mkdir 只传错误参数，不额外传递 undefined。
    if (name === 'access' || name === 'mkdir') {
      original(...args, (error, first) => {
        if (name === 'mkdir' && first !== undefined) callback(error, first)
        else callback(error)
      })
      return
    }
    original(...args, callback)
  }, name, defaults.has(name) ? 1 : slots + 1)
}

export function installFileApi(fs, memory) {
  constructorNames({ Dirent: fs.Dirent, Dir: fs.Dir, Utf8Stream: fs.Utf8Stream })
  signature(fs.Dirent, 'Dirent', 3)
  for (const [name, slots] of Object.entries(signatures)) {
    fs[name] = callbackApi(name, slots, fs[name])
    // 宿主转译器以函数身份识别同步调用，因此保留原方法，仅还原公开签名。
    const key = name + 'Sync'
    signature(fs[key], key, defaults.has(name) ? 1 : slots)
  }
  signature(fs.existsSync, 'existsSync', 1)
  signature(fs.mkdtempDisposableSync, 'mkdtempDisposableSync', 2)
  const io = fs.promises
  if (memory) {
    // 内存卷部分入口是通用回调适配器。按异步函数约定，将同步参数错误转成 Promise 拒绝。
    for (const name of ['access', 'open', 'rename', 'truncate', 'rm', 'rmdir', 'mkdir', 'readlink',
      'symlink', 'lstat', 'stat', 'link', 'unlink', 'chmod', 'lchmod', 'lchown', 'chown', 'utimes',
      'lutimes', 'realpath', 'mkdtemp', 'copyFile', 'cp']) {
      const original = io[name]
      const arity = defaults.has(name) || name === 'access' || name === 'truncate' ? 1 : signatures[name]
      io[name] = signature(async (...args) => {
        validateOptions(name, args)
        return original(...args)
      }, name, arity)
    }
    const watch = io.watch
    io.watch = async function *watchDirectory(file, options = undefined) {
      yield* watch(file, options)
    }
  }
  return fs
}
