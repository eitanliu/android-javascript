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

export function isHostOperation(value) {
  return operations.has(value)
}

export function alternateCall(fn, implementation) {
  alternates.set(fn, implementation)
}

export function exposedOperation(fn, receiver) {
  if (typeof fn !== 'function' || operations.has(fn)) return fn
  const operation = hostOperation(fn.name, (...args) => Reflect.apply(fn, receiver, args))
  Object.defineProperty(operation, 'length', { value: fn.length })
  for (const key of Object.keys(fn)) Object.defineProperty(operation, key, Object.getOwnPropertyDescriptor(fn, key))
  return operation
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

operationTarget.assert = value => ({
  throws: value.rejects.bind(value),
  doesNotThrow: value.doesNotReject.bind(value),
})

// 按数组原顺序执行需要宿主结果的同步回调。保留稀疏位置、短路和初始累加值语义。
operationTarget.array = values => new Proxy(Object.create(null), {
  get(_, name) {
    if (!Array.isArray(values) || values[name] !== Array.prototype[name]) {
      throw Object.assign(new Error('Expected a native Array method'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    return async (fn, ...args) => {
      const length = values.length
      const result = name === 'map' ? new Array(length) : []
      const reverse = name === 'reduceRight' || name === 'findLast' || name === 'findLastIndex'
      const reduce = name === 'reduce' || name === 'reduceRight'
      const find = name === 'find' || name === 'findLast'
      const findIndex = name === 'findIndex' || name === 'findLastIndex'
      let accumulator = args[0]
      let initialized = args.length !== 0
      for (let count = 0; count < length; count++) {
        const index = reverse ? length - count - 1 : count
        if (!(index in values) && !find && !findIndex) continue
        const item = values[index]
        if (reduce) {
          accumulator = initialized ? await fn(accumulator, item, index, values) : item
          initialized = true
          continue
        }
        const value = await fn.call(args[0], item, index, values)
        if (name === 'map') result[index] = value
        if (name === 'flatMap') {
          if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) if (i in value) result.push(value[i])
          } else result.push(value)
        }
        if (name === 'filter' && value) result.push(item)
        if (name === 'some' && value) return true
        if (name === 'every' && !value) return false
        if (find && value) return item
        if (findIndex && value) return index
      }
      if (reduce) {
        if (!initialized) throw new TypeError('Reduce of empty array with no initial value')
        return accumulator
      }
      if (name === 'some') return false
      if (name === 'every') return true
      if (findIndex) return -1
      if (name === 'filter' || name === 'map' || name === 'flatMap') return result
    }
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
      if (name === 'readdir') return io.readdir(input, args[0], false)
      if (name === 'cp') return io.cp(input, args[0], args[1], true)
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
