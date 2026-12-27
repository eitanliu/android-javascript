import { invalidArgumentType } from './platform-operations'
import { fileInteger, fileMode, ownership } from './file-metadata'
import { pathModules } from './paths'
import { constructorNames } from './properties'
import { inspect } from 'node-inspect-extracted'
import { checkAbort } from './file-writers'
import { isStandardOutput, writeOutput } from './standard-output'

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

const flags = new Set([
  'r', 'rs', 'sr', 'r+', 'rs+', 'sr+', 'w', 'wx', 'xw', 'w+', 'wx+', 'xw+',
  'a', 'ax', 'xa', 'as', 'sa', 'a+', 'ax+', 'xa+', 'as+', 'sa+',
])

function validateFlags(value, name = 'flags') {
  if (typeof value === 'number') fileInteger(name, value, -0x80000000, 0x7fffffff)
  else if (value != null && !flags.has(value)) {
    throw Object.assign(new TypeError("The argument 'flags' is invalid. Received " + inspect(value)), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
}

function validateReadOptions(options) {
  if (options == null || typeof options === 'function') return
  if (typeof options !== 'object' && typeof options !== 'string') {
    invalidArgumentType('options', 'one of type string or object', options)
  }
  const { signal, buffer } = options
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (buffer !== undefined && typeof buffer !== 'function' && !ArrayBuffer.isView(buffer)) {
    invalidArgumentType('options.buffer', 'of type function or an instance of Buffer, TypedArray, or DataView', buffer)
  }
}

function validateOptions(name, args) {
  const options = args[1]
  if (name === 'open') {
    if (args[2] != null) fileMode(args[2])
    validateFlags(options)
  }
  if (name === 'readFile' || name === 'writeFile' || name === 'appendFile') {
    const config = name === 'readFile' ? options : args[2]
    const encoding = typeof config === 'string' ? config : config?.encoding
    if (encoding && encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
      throw Object.assign(new TypeError("The argument 'encoding' is invalid encoding. Received " + inspect(encoding)), {
        code: 'ERR_INVALID_ARG_VALUE',
      })
    }
    if (name === 'readFile') validateReadOptions(config)
  }
  if (name === 'access' && options != null) {
    if (typeof options !== 'number') {
      throw Object.assign(new TypeError('mode must be int32 or null/undefined'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (!Number.isFinite(options)) {
      throw Object.assign(new RangeError('mode is out of range'), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (Math.trunc(options) < 0 || Math.trunc(options) > 7) {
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
    if (name === 'mkdir') {
      if (typeof options === 'number' || typeof options === 'string') fileMode(options)
      else if (options?.mode !== undefined) fileMode(options.mode, 'options.mode')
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

// 在路径归一化之前判断空输入。空字符串和空字节视图都不代表当前工作目录。
const lookups = new Set(['access', 'stat', 'lstat', 'open', 'readFile', 'readdir', 'statfs'])

export function emptyPath(value) {
  return value === '' || (ArrayBuffer.isView(value) && !value.byteLength)
}

export function missingPath(name, path = '') {
  const syscall = name === 'readFile' ? 'open' : name === 'readdir' ? 'scandir' : name
  return Object.assign(new Error("ENOENT: no such file or directory, " + syscall + " '" + path + "'"), {
    code: 'ENOENT', errno: -2, syscall, path,
  })
}

export function checkEmptyLookup(name, args, sync) {
  if (name === 'opendir') throw directoryError(missingPath(name), sync)
  if (!lookups.has(name)) return
  const options = args[1]
  if (name === 'readFile') {
    if (!sync) checkAbort(options?.signal)
    validateFlags(options?.flag, 'options.flag')
  }
  if ((name === 'stat' || (sync && name === 'lstat')) && options?.throwIfNoEntry === false) return
  throw missingPath(name)
}

function validateWrite(args) {
  const [, data, options] = args
  if (typeof data === 'string') {
    if (typeof args[3] === 'string' && args[3].toLowerCase() === 'hex' && data.length % 2) {
      const message = "The argument 'encoding' is invalid for data of length " + data.length + '. Received ' + inspect(args[3])
      throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    return
  }
  const object = typeof options === 'object'
  const offset = (object ? options?.offset : options) ?? 0
  const size = object ? options?.length : args[3]
  const position = object ? options?.position : args[4]
  fileInteger('offset', offset, 0, Number.MAX_SAFE_INTEGER)
  const available = data.byteLength - offset
  const length = typeof size === 'number' ? size : available
  function range(name, expected, value) {
    const message = 'The value of "' + name + '" is out of range. It must be ' + expected + '. Received ' + value
    throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
  }
  if (available < 0) range('offset', '<= ' + data.byteLength, offset)
  if (length > available) range('length', '<= ' + available, length)
  if (length < 0) range('length', '>= 0', length)
  fileInteger('length', length, 0, 0x7fffffff)
  args[2] = offset
  args[3] = length
  args[4] = typeof position === 'number' ? position : null
}

export function standardWrite(name, args, callback) {
  if (name === 'write') validateWrite(args)
  return writeOutput(name, args, callback)
}

// 工厂接收整个文件大小，不受描述符当前偏移影响。校验完成之前不能消费任何文件数据。
function* bufferReads(options, stat, signal) {
  const size = stat.isFile() ? stat.size : 0
  const factory = typeof options.buffer === 'function'
  const view = factory ? options.buffer(size) : options.buffer
  if (!ArrayBuffer.isView(view)) {
    invalidArgumentType('options.buffer()', 'an instance of Buffer, TypedArray, or DataView', view)
  }
  const name = factory ? 'options.buffer().byteLength' : 'options.buffer.byteLength'
  if (size > view.byteLength) {
    const message = "The property '" + name + "' is smaller than the file size of " + size +
      ' bytes. Received ' + view.byteLength
    throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  const buffer = Buffer.from(view.buffer, view.byteOffset, view.byteLength)
  const length = size || buffer.length
  let offset = 0
  while (offset < length) {
    checkAbort(signal)
    const count = yield [buffer, offset, Math.min(length - offset, 512 * 1024), null]
    if (!count) break
    offset += count
  }
  if (!size && offset === length) {
    checkAbort(signal)
    if (yield [Buffer.alloc(1), 0, 1, null]) {
      const message = "The property '" + name + "' is too small to contain the entire file. Received " + length
      throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  }
  const result = buffer.subarray(0, offset)
  return options.encoding ? result.toString(options.encoding) : result
}

function bufferedSync(fs, file, options) {
  const owned = typeof file !== 'number'
  const fd = owned ? fs.openSync(file, options.flag ?? 'r') : file
  try {
    const reader = bufferReads(options, fs.fstatSync(fd))
    let step = reader.next()
    while (!step.done) step = reader.next(fs.readSync(fd, ...step.value))
    return step.value
  } finally {
    if (owned) fs.closeSync(fd)
  }
}

const bufferedReaders = new WeakMap()

export function installReadFile(fs, FileHandle, fromDescriptor) {
  const byHandle = FileHandle.prototype.readFile
  const byPath = fs.promises.readFile
  async function buffered(file, options, sync = false) {
    const owned = !(file instanceof FileHandle) && typeof file !== 'number'
    const signal = sync ? undefined : options.signal
    checkAbort(signal)
    const handle = owned ? await fs.promises.open(file, options.flag ?? 'r')
      : typeof file === 'number' ? fromDescriptor(file) : file
    try {
      const stat = await handle.stat()
      checkAbort(signal)
      const reader = bufferReads(options, stat, signal)
      let step = reader.next()
      while (!step.done) step = reader.next((await handle.read(...step.value)).bytesRead)
      return step.value
    } finally {
      if (owned) await handle.close()
    }
  }
  bufferedReaders.set(fs, buffered)
  async function readFile(file, options) {
    validateOptions('readFile', [file, options])
    const handle = file instanceof FileHandle
    if (!handle) {
      checkAbort(options?.signal)
      validatePath(file)
      validateFlags(options?.flag || 'r')
    }
    const encoding = typeof options === 'string' ? options : options?.encoding
    // Promise 路径先打开文件，再创建解码器。句柄入口则在检查取消信号之前创建解码器。
    if (encoding === 'buffer') {
      if (!handle) {
        const opened = await fs.promises.open(file, options.flag || 'r')
        await opened.close()
      }
      throw Object.assign(new TypeError('Unknown encoding: buffer'), { code: 'ERR_UNKNOWN_ENCODING' })
    }
    if (handle) {
      checkAbort(options?.signal)
      validateDescriptor(file.fd)
    }
    if (options?.buffer !== undefined) return buffered(file, options)
    let result
    try {
      result = handle ? await byHandle.call(file, options) : await byPath(file, options)
    } catch (error) {
      if (error?.code === 'ENOENT' && error.syscall === 'readFile') throw missingPath('open', error.path)
      throw error
    }
    checkAbort(options?.signal)
    return result
  }
  fs.promises.readFile = readFile
  const methods = {
    readFile(options) {
      if (this.fd === -1) {
        return Promise.reject(Object.assign(new Error('file closed'), { code: 'EBADF', syscall: 'readFile' }))
      }
      return readFile(this, options)
    },
  }
  FileHandle.prototype.readFile = methods.readFile
}

export function bufferedHostRead(fs, file, options) {
  return bufferedReaders.get(fs)(file, options, true)
}

function callbackApi(name, slots, original, memory, fs) {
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
    if (isStandardOutput(name, args[0])) return standardWrite(name, args, callback)
    if (name === 'readFile' && typeof args[0] !== 'number') {
      try {
        checkAbort(args[1]?.signal)
      } catch (error) {
        callback(error)
        return
      }
      validateFlags(args[1]?.flag, 'options.flag')
    }
    if ((lookups.has(name) || name === 'mkdir') && emptyPath(args[0])) {
      setImmediate(callback, missingPath(name))
      return
    }
    // 内存卷把回调放入微任务。文件 I/O 完成通知需要等本轮微任务排空。
    const done = memory ? (...values) => setImmediate(callback, ...values) : callback
    if (name === 'readFile') {
      const options = args[1]
      if (options?.buffer !== undefined) {
        bufferedReaders.get(fs)(args[0], options).then(data => done(null, data), error => done(error))
      } else original(...args, done)
      return
    }
    if (name === 'open') {
      args[1] ??= 'r'
      original(...args, done)
      return
    }
    if (name === 'readv' || name === 'write') {
      const input = args[1]
      if (name === 'write') validateWrite(args)
      else if (!input.length) {
        const error = Object.assign(new Error('EINVAL: invalid argument, read'), { code: 'EINVAL', errno: -22, syscall: 'read' })
        callback(error, 0, input)
        return
      } else if (typeof args[2] !== 'number') args[2] = null
      original(...args, (error, count) => done(error, count || 0, input))
      return
    }
    if (name === 'close') {
      try {
        original(args[0], error => done(error))
      } catch (error) {
        if (!memory || error.code !== 'EBADF') throw error
        done(error)
      }
      return
    }
    if (name === 'read' && args[1] == null) args[1] = {}
    // access 与没有新建目录路径的 mkdir 只传错误参数，不额外传递 undefined。
    if (name === 'access' || name === 'mkdir') {
      original(...args, (error, first) => {
        if (name === 'mkdir' && first !== undefined) done(error, first)
        else done(error)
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
    fs[name] = callbackApi(name, slots, fs[name], memory, fs)
    // 宿主转译器以函数身份识别同步调用，因此保留原方法，仅还原公开签名。
    const key = name + 'Sync'
    if (memory && (name === 'write' || name === 'writev')) {
      const original = fs[key]
      fs[key] = (...args) => {
        if (!isStandardOutput(name, args[0])) return original(...args)
        validateFileCall(name, args)
        return standardWrite(name, args)
      }
    }
    if (memory && lookups.has(name)) {
      const original = fs[key]
      fs[key] = (...args) => {
        if (name === 'readFile' && !emptyPath(args[0])) {
          validateOptions(name, args)
          if (args[1]?.buffer !== undefined) return bufferedSync(fs, args[0], args[1])
        }
        if (!emptyPath(args[0])) return original(...args)
        validateOptions(name, args)
        return checkEmptyLookup(name, args, true)
      }
    }
    signature(fs[key], key, defaults.has(name) ? 1 : slots)
  }
  if (memory) {
    const exists = fs.existsSync
    fs.existsSync = file => !emptyPath(file) && exists(file)
  }
  signature(fs.existsSync, 'existsSync', 1)
  signature(fs.mkdtempDisposableSync, 'mkdtempDisposableSync', 2)
  const io = fs.promises
  // 两种卷都在路径解析前拒绝空输入。内存卷还需把同步参数错误转换为 Promise 拒绝。
  const methods = memory ? [...lookups, 'rename', 'truncate', 'rm', 'rmdir', 'mkdir', 'readlink', 'symlink',
    'link', 'unlink', 'chmod', 'lchmod', 'lchown', 'chown', 'utimes', 'lutimes', 'realpath', 'mkdtemp', 'copyFile', 'cp'] : lookups
  for (const name of methods) {
    const original = io[name]
    const arity = memory && name !== 'readFile' && name !== 'readdir'
      ? defaults.has(name) || name === 'access' || name === 'truncate' ? 1 : signatures[name]
      : original.length
    io[name] = signature(async (...args) => {
      const missing = lookups.has(name) && emptyPath(args[0])
      if ((memory && name !== 'readFile') || missing) validateOptions(name, args)
      if (missing) return checkEmptyLookup(name, args, false)
      return original(...args)
    }, name, arity)
  }
  return fs
}
