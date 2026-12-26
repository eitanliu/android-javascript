import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { closeDescriptor, preopenDirectories, transferFile, volumeCalls } from './wasi-volume'

// WASI preview1 的错误号与宿主 errno 不同。标准流和内存卷描述符都只属于当前 WASI 实例。
const AGAIN = 6
const BADF = 8
const INVAL = 28
const IO = 29
const NOSYS = 52
const NOTSOCK = 57
const NOTSUP = 58
const OVERFLOW = 61
const NOTCAPABLE = 76
const READ = 2n
const SET_FLAGS = 8n
const WRITE = 64n
const standard = ['stdin', 'stdout', 'stderr']

function object(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidArgumentType(key, 'of type object', value)
}

function initError(code, errno) {
  throw Object.assign(new Error(code + ', uvwasi_init'), { code, errno, syscall: 'uvwasi_init' })
}

function descriptors(options) {
  const fds = new Map()
  for (const [fd, name] of standard.entries()) {
    const value = options[name]
    const index = value === undefined ? fd : value
    if (typeof index !== 'number') invalidArgumentType('options.' + name, 'of type number', index)
    if (!Number.isInteger(index) || index < 0 || index > 0x7fffffff) {
      throw Object.assign(new RangeError('Invalid file descriptor for ' + name), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (index >= standard.length) initError('UVWASI_EBADF', BADF)
    fds.set(fd, { stream: standard[index], rights: SET_FLAGS | (index === 0 ? READ : WRITE), flags: 0 })
  }
  return fds
}

function strings(input) {
  const values = Array.from(input, value => Buffer.from(String(value).split('\0', 1)[0] + '\0'))
  const size = values.reduce((n, bytes) => n + bytes.length, 0)
  return {
    sizes(memory, count, length) {
      memory.check(count, 4)
      memory.check(length, 4)
      memory.view.setUint32(count, values.length, true)
      memory.view.setUint32(length, size, true)
      return 0
    },
    get(memory, pointers, offset) {
      memory.check(pointers, values.length * 4)
      memory.check(offset, size)
      if (!values.length) return INVAL
      for (const bytes of values) {
        memory.view.setUint32(pointers, offset, true)
        memory.bytes.set(bytes, offset)
        pointers += 4
        offset += bytes.length
      }
      return 0
    },
  }
}

// 每次系统调用重新取得 buffer。memory.grow() 之后原先的视图可能已经失效。
class GuestMemory {
  constructor(memory) {
    const buffer = memory.buffer
    this.view = new DataView(buffer)
    this.bytes = new Uint8Array(buffer)
  }

  check(start, length) {
    if (start < 0 || length < 0 || start >= this.bytes.length || start + length > this.bytes.length) throw OVERFLOW
  }

  vectors(offset, count) {
    this.check(offset, count * 8)
    const vectors = []
    for (let i = 0; i < count; i++, offset += 8) {
      const start = this.view.getUint32(offset, true)
      const length = this.view.getUint32(offset + 4, true)
      this.check(start, length)
      vectors.push(this.bytes.subarray(start, start + length))
    }
    return vectors
  }
}

function transfer(memory, descriptor, start, count, result, write) {
  memory.check(result, 4)
  const vectors = memory.vectors(start, count)
  if (!descriptor) return BADF
  if (!(descriptor.rights & (write ? WRITE : READ))) return NOTCAPABLE
  const total = vectors.reduce((n, bytes) => n + bytes.length, 0)
  if (total > 0xffffffff) return OVERFLOW
  if (descriptor.link) return transferFile(memory, descriptor, vectors, result, write)
  const stream = process[descriptor.stream]
  let transferred = 0
  try {
    if (write && total) {
      if (stream.destroyed || stream.writableEnded) return IO
      stream.write(Buffer.concat(vectors, total))
      transferred = total
    } else if (total) {
      // WASM 导入不能等待宿主端口。只消费已到达的字节，后续输入由调用方重试。
      for (const vector of vectors) {
        if (!vector.length) continue
        const chunk = stream.read(Math.min(vector.length, stream.readableLength))
        if (chunk == null) {
          if (!transferred && !stream.readableEnded && stream.readable) return AGAIN
          break
        }
        const bytes = Buffer.from(chunk)
        const size = Math.min(vector.length, bytes.length)
        vector.set(bytes.subarray(0, size))
        if (size < bytes.length) stream.unshift(bytes.subarray(size))
        transferred += size
        if (size < vector.length) break
      }
    }
  } catch {
    return IO
  }
  memory.view.setUint32(result, transferred, true)
  return 0
}

function clock(memory, id, address, resolution) {
  memory.check(address, 8)
  if (id === 2 || id === 3) return NOSYS
  if (id !== 0 && id !== 1) return INVAL
  const time = id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint()
  memory.view.setBigUint64(address, resolution ? 1000000n : time, true)
  return 0
}

// 拒绝没有对应能力的调用。先核实描述符是否存在，不能把未授权路径映射到宿主目录。
const unsupported = {
  fd_advise: 4, fd_allocate: 3, fd_datasync: 1, fd_filestat_set_times: 4, fd_sync: 1,
  path_filestat_set_times: 7, path_link: 7, path_readlink: 6, path_symlink: 5,
  sock_accept: 3, sock_recv: 6, sock_send: 5, sock_shutdown: 2,
}

// i64 在 WebAssembly 的 JS 导入边界以 bigint 传入，其余指针和计数按无符号 32 位校验。
const wideArguments = {
  clock_time_get: [1], fd_advise: [1, 2], fd_allocate: [1, 2], fd_fdstat_set_rights: [1, 2],
  fd_filestat_set_size: [1], fd_filestat_set_times: [1, 2], fd_pread: [3], fd_pwrite: [3],
  fd_readdir: [3], fd_seek: [1], path_filestat_set_times: [4, 5], path_open: [5, 6],
}

function imports(fds, args, env, getMemory, exit) {
  const syscalls = {
    ...volumeCalls(fds),
    args_get: args.get,
    args_sizes_get: args.sizes,
    environ_get: env.get,
    environ_sizes_get: env.sizes,
    clock_res_get: (memory, id, address) => clock(memory, id, address, true),
    clock_time_get: (memory, id, precision, address) => clock(memory, id, address, false),
    fd_read: (memory, fd, start, count, result) => transfer(memory, fds.get(fd), start, count, result, false),
    fd_write: (memory, fd, start, count, result) => transfer(memory, fds.get(fd), start, count, result, true),
    fd_close: (memory, fd) => closeDescriptor(fds, fd),
    fd_renumber(memory, from, to) {
      if (!fds.has(from) || !fds.has(to)) return BADF
      if (from !== to) {
        const entry = fds.get(from)
        closeDescriptor(fds, to)
        if (entry.file) entry.file.fd = to
        fds.set(to, entry)
        fds.delete(from)
      }
      return 0
    },
    fd_fdstat_get(memory, fd, address) {
      memory.check(address, 24)
      const entry = fds.get(fd)
      if (!entry) return BADF
      memory.bytes.fill(0, address, address + 24)
      memory.view.setUint8(address, entry.type ?? (process[entry.stream].isTTY ? 2 : 0))
      memory.view.setUint16(address + 2, entry.flags, true)
      memory.view.setBigUint64(address + 8, entry.rights, true)
      memory.view.setBigUint64(address + 16, entry.inherited ?? 0n, true)
      return 0
    },
    fd_fdstat_set_flags(memory, fd, flags) {
      const entry = fds.get(fd)
      if (!entry) return BADF
      if (!(entry.rights & SET_FLAGS)) return NOTCAPABLE
      if (flags & ~(entry.link ? 5 : 4)) return NOTSUP
      entry.flags = flags
      return 0
    },
    fd_fdstat_set_rights(memory, fd, base, inherited) {
      const entry = fds.get(fd)
      if (!entry) return BADF
      if ((base & ~entry.rights) || (inherited & ~(entry.inherited ?? 0n))) return NOTCAPABLE
      entry.rights = base
      entry.inherited = inherited
      return 0
    },
    random_get(memory, start, length) {
      memory.check(start, length)
      try {
        // 只使用系统随机池。池不足时允许客户程序稍后重试。
        globalThis.crypto.getRandomValues(memory.bytes.subarray(start, start + length))
        return 0
      } catch (error) {
        return error.code === 'ERR_SYNC_CALL_UNSUPPORTED' || error.name === 'QuotaExceededError' ? AGAIN : IO
      }
    },
    poll_oneoff: (memory, subscriptions, events, count, result) => count ? NOSYS : INVAL,
    proc_raise: (memory, signal) => NOTSUP,
    sched_yield: memory => 0,
  }
  const api = {}
  function register(name, arity, invoke) {
    const call = (...values) => {
      const memory = getMemory()
      if (!memory) throw Object.assign(new Error('wasi.start() has not been called'), { code: 'ERR_WASI_NOT_STARTED' })
      if (values.length !== arity) return INVAL
      for (const [index, value] of values.entries()) {
        if (wideArguments[name]?.includes(index)) {
          if (typeof value !== 'bigint') return INVAL
        } else if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return INVAL
      }
      try {
        return invoke(new GuestMemory(memory), ...values)
      } catch (error) {
        if (Number.isInteger(error)) return error
        throw error
      }
    }
    Object.defineProperties(call, { name: { value: name }, length: { value: arity } })
    api[name] = call
  }
  for (const [name, invoke] of Object.entries(syscalls)) register(name, invoke.length - 1, invoke)
  for (const [name, arity] of Object.entries(unsupported)) {
    register(name, arity, (memory, ...values) => {
      const fd = values[name === 'path_symlink' ? 2 : 0]
      if (!fds.has(fd)) return BADF
      if (name.startsWith('sock_')) return NOTSOCK
      return NOTCAPABLE
    })
  }
  api.proc_exit = exit
  return api
}

class WASI {
  #name
  #memory
  #exit = Symbol()
  #code = 0

  constructor(options = {}) {
    object(options, 'options')
    const { version, args = [], env = {}, preopens = {}, returnOnExit = true } = options
    if (typeof version !== 'string') invalidArgumentType('options.version', 'of type string', version)
    if (version !== 'preview1' && version !== 'unstable') {
      throw Object.assign(new TypeError('Unsupported WASI version: ' + version), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    this.#name = version === 'preview1' ? 'wasi_snapshot_preview1' : 'wasi_unstable'
    if (!Array.isArray(args)) invalidArgumentType('options.args', 'an instance of Array', args)
    object(env, 'options.env')
    object(preopens, 'options.preopens')
    const fds = descriptors(options)
    preopenDirectories(fds, preopens, initError)
    if (typeof returnOnExit !== 'boolean') invalidArgumentType('options.returnOnExit', 'of type boolean', returnOnExit)
    const environment = []
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) environment.push(key + '=' + String(value))
    }
    this.wasiImport = imports(fds, strings(args), strings(environment), () => this.#memory, code => {
      if (!returnOnExit) process.exit(code)
      this.#code = code
      throw this.#exit
    })
  }

  getImportObject() {
    return { [this.#name]: this.wasiImport }
  }

  finalizeBindings(instance, { memory = instance?.exports?.memory } = {}) {
    if (this.#memory) {
      throw Object.assign(new Error('WASI instance has already started'), { code: 'ERR_WASI_ALREADY_STARTED' })
    }
    object(instance, 'instance')
    object(instance.exports, 'instance.exports')
    if (!(memory instanceof WebAssembly.Memory)) {
      invalidArgumentType('instance.exports.memory', 'a WebAssembly.Memory object', memory)
    }
    this.#memory = memory
  }

  start(instance) {
    this.finalizeBindings(instance)
    const { _start, _initialize } = instance.exports
    if (typeof _start !== 'function') invalidArgumentType('instance.exports._start', 'of type function', _start)
    if (_initialize !== undefined) invalidArgumentType('instance.exports._initialize', 'undefined', _initialize)
    try {
      _start()
    } catch (error) {
      if (error !== this.#exit) throw error
    }
    return this.#code
  }

  initialize(instance) {
    this.finalizeBindings(instance)
    const { _start, _initialize } = instance.exports
    if (_start !== undefined) invalidArgumentType('instance.exports._start', 'undefined', _start)
    if (_initialize === undefined) return
    if (typeof _initialize !== 'function') invalidArgumentType('instance.exports._initialize', 'of type function', _initialize)
    _initialize()
  }
}

constructorNames({ WASI })
export const wasi = { WASI }
