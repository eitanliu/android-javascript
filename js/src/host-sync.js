// 默认模式的同步调用只能由编译后的调用点进入。未转换的代码在发起 I/O 前失败。
const entry = Object.freeze({})
const operations = new WeakSet()
const methods = new WeakSet()
const alternates = new WeakMap()

export function hostOperation(name, task) {
  const method = {
    [name](...args) {
      if (this !== entry) {
        throw Object.assign(new Error(name + ' requires a supported script call site'), {
          code: 'ERR_SYNC_CALL_UNSUPPORTED', syscall: name,
        })
      }
      return task(...args)
    },
  }[name]
  operations.add(method)
  return method
}

export function operationTarget(fn) {
  if (operations.has(fn)) return fn.bind(entry)
  return alternates.get(fn) ?? fn
}

export function alternateCall(fn, implementation) {
  alternates.set(fn, implementation)
}

export function hostMethod(name, task) {
  const method = {
    [name](token, ...args) {
      if (token !== entry) {
        throw Object.assign(new Error(name + ' requires a supported script call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
      }
      return Reflect.apply(task, this, args)
    },
  }[name]
  methods.add(method)
  return method
}

// 成员调用保留原有接收者并只求值一次，例如 createSocket(...).bindSync(...)。
operationTarget.receiver = value => new Proxy(Object.create(null), {
  get(_, key) {
    const method = value[key]
    if (methods.has(method)) return method.bind(value, entry)
    return typeof method === 'function' ? method.bind(value) : method
  },
})

const paths = [
  'access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'lchmod', 'lchown', 'link', 'lstat',
  'lutimes', 'mkdir', 'mkdtemp', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rename',
  'rm', 'rmdir', 'stat', 'statfs', 'symlink', 'truncate', 'unlink', 'utimes', 'writeFile',
]

const handles = {
  close: 'close', fchmod: 'chmod', fchown: 'chown', fdatasync: 'datasync', fstat: 'stat',
  fsync: 'sync', ftruncate: 'truncate', futimes: 'utimes', read: 'read', readv: 'readv', write: 'write', writev: 'writev',
}

export const fileNames = new Set([...paths, ...Object.keys(handles), 'open', 'exists', 'glob', 'mkdtempDisposable']
  .map(name => name + 'Sync'))

export function hostSyncFiles(fs, descriptor) {
  const io = fs.promises
  for (const name of paths) {
    const method = name + 'Sync'
    fs[method] = hostOperation(method, async (input, ...args) => {
      if (typeof input === 'number') {
        if (name === 'readFile') return descriptor(input).readFile(...args)
        if (name === 'writeFile' || name === 'appendFile') return descriptor(input).writeFile(...args)
        if (name === 'truncate') return descriptor(input).truncate(...args)
      }
      try {
        return await io[name](input, ...args)
      } catch (error) {
        if ((name === 'stat' || name === 'lstat') && error.code === 'ENOENT' && args[0]?.throwIfNoEntry === false) return
        throw error
      }
    })
  }
  fs.realpathSync.native = fs.realpathSync
  fs.existsSync = hostOperation('existsSync', async file => {
    try {
      await io.access(file)
      return true
    } catch {
      return false
    }
  })
  fs.openSync = hostOperation('openSync', async (...args) => (await io.open(...args)).fd)
  for (const [name, action] of Object.entries(handles)) {
    const method = name + 'Sync'
    fs[method] = hostOperation(method, async (fd, ...args) => {
      if (!Number.isInteger(fd) || fd < 0) {
        const Failure = typeof fd === 'number' ? RangeError : TypeError
        throw Object.assign(new Failure('Invalid file descriptor'), {
          code: typeof fd === 'number' ? 'ERR_OUT_OF_RANGE' : 'ERR_INVALID_ARG_TYPE',
        })
      }
      const result = await descriptor(fd)[action](...args)
      if (name.startsWith('read')) return result.bytesRead
      if (name.startsWith('write')) return result.bytesWritten
      return result
    })
  }
  fs.globSync = hostOperation('globSync', async (...args) => {
    const result = []
    for await (const item of io.glob(...args)) result.push(item)
    return result
  })
  fs.mkdtempDisposableSync = hostOperation('mkdtempDisposableSync', async (...args) => {
    const folder = await io.mkdtemp(...args)
    const remove = hostOperation('remove', () => io.rm(folder, { recursive: true, force: true }))
    return { path: folder, remove, [Symbol.dispose]: remove }
  })
  return fs
}
