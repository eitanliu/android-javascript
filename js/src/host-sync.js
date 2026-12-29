import { fileData } from './file-writers'
import { bufferedHostRead, checkEmptyLookup, directoryError, emptyPath, standardWrite, validateFileCall } from './file-api'
import { isStandardOutput } from './standard-output'
import { bindReaction, hasPromisePrototype, resumeContext } from './async-hooks'

// 默认模式的同步调用只能由编译后的调用点进入。未转换的代码在发起 I/O 前失败。
const entry = Object.freeze({})
const operations = new WeakSet()
const boundOperations = new WeakSet()
const methods = new WeakSet()
const alternates = new WeakMap()

export function hostOperation(name, task, validate) {
  const method = {
    [name](...args) {
      // 路径校验已能确定的结果无需等待宿主端口，合法路径仍走原调用点检查。
      const local = validate?.(args)
      if (local !== undefined) return local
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

operationTarget.context = resumeContext

export function isHostOperation(value) {
  return operations.has(value) || boundOperations.has(value)
}

export function alternateCall(fn, implementation) {
  alternates.set(fn, implementation)
}

const fileConsumers = new WeakMap()
export function fileConsumer(fn, consume) {
  fileConsumers.set(fn, consume)
}

// 入口即使被调用方替换也只求值一次。非原生组合保留原接收者和原同步调用。
operationTarget.fileConsumer = (fn, owner) => fileConsumers.get(fn) ??
  (invoke => invoke((...args) => Reflect.apply(fn, owner, args), handle => handle))
operationTarget.fileConsumers = owner => new Proxy(Object.create(null), {
  get(_, key) { return operationTarget.fileConsumer(owner[key], owner) },
})

// 同一个回调可能既交给同步消费者，又由异步调度器稍后执行。保留原函数和闭包，
// 只在消费方接收 Promise 时选用可等待的实现。不能先调用一次、遇错后重放副作用。
const callbacks = new WeakMap()
operationTarget.callback = (name, fn, task) => {
  if (name && !fn.name) Object.defineProperty(fn, 'name', { value: name, configurable: true })
  callbacks.set(fn, task)
  return fn
}
operationTarget.awaited = fn => callbacks.get(fn) ?? operationTarget(fn)

// 异步消费者只选用已登记的回调副本，不将直接传入的宿主操作改成可执行入口。
export function awaitableCallback(fn) {
  return callbacks.get(fn) ?? fn
}

const reactions = new Set([Promise.prototype.then, Promise.prototype.catch, Promise.prototype.finally])
// catch/finally 会再次分派给接收者的 then。自定义实现必须得到原始实参，判断时不能求值 getter。
function nativeReaction(receiver, method) {
  if (!reactions.has(method)) return false
  if (method === Promise.prototype.then) return true
  if (!hasPromisePrototype(receiver)) return false
  for (let owner = receiver; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'then')
    if (descriptor) return descriptor.value === Promise.prototype.then
  }
  return false
}

operationTarget.scheduled = receiver => receiver == null ? receiver : new Proxy(Object.create(null), {
  get(_, key) {
    const method = receiver[key]
    if (typeof method !== 'function') return method
    const task = operationTarget.awaited(method)
    if (method === Function.prototype.call || method === Function.prototype.apply) {
      return (...args) => Reflect.apply(method, operationTarget.awaited(receiver), args)
    }
    if (method === Reflect.apply) return (fn, self, args) => Reflect.apply(operationTarget.awaited(fn), self, args)
    return (...args) => {
      if (nativeReaction(receiver, method)) {
        const count = method === Promise.prototype.then ? 2 : 1
        for (let i = 0; i < Math.min(args.length, count); i++) args[i] = bindReaction(operationTarget.awaited(args[i]))
      }
      return Reflect.apply(task, receiver, args)
    }
  },
})

// 仅标记真正触发的默认构造，不等待调用者显式传入的值。
operationTarget.defaults = new WeakMap()
operationTarget.optional = value => {
  const marker = {}
  operationTarget.defaults.set(marker, value)
  return marker
}

// 无自定义构造器的子类会原样转发所有参数。保留 new.target 和子类自己的字段初始化。
operationTarget.derived = Type => {
  const handler = alternates.get(Object.getPrototypeOf(Type))
  if (!handler) return Type
  return function (...args) {
    return Reflect.construct(handler, args, Type)
  }
}

export function exposedOperation(fn, receiver) {
  if (typeof fn !== 'function' || operations.has(fn)) return fn
  if (callbacks.has(fn)) {
    boundOperations.add(fn)
    alternateCall(fn, callbacks.get(fn))
    return fn
  }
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
    if (alternates.has(method)) return operationTarget(method).bind(value)
    if (isHostOperation(method)) return operationTarget(method)
    return typeof method === 'function' ? method.bind(value) : method
  },
})

// 动态索引可能选中表内的普通方法，保留其接收者并只读取一次属性。
operationTarget.codecTable = value => new Proxy(Object.create(null), {
  get(_, key) {
    const method = value[key]
    if (typeof method !== 'function') return method
    return alternates.get(method) ?? method.bind(value)
  },
})

// 保留普通绑定函数的接收者和预填参数。只有可等待的调用点可以进入宿主版本。
operationTarget.binding = value => ({
  bind(receiver, ...args) {
    const fn = value.bind(receiver, ...args)
    if (callbacks.has(value)) callbacks.set(fn, callbacks.get(value).bind(receiver, ...args))
    if (isHostOperation(value) || alternates.has(value)) {
      boundOperations.add(fn)
      alternateCall(fn, operationTarget(value).bind(receiver, ...args))
    }
    return fn
  },
})

operationTarget.assert = value => ({
  throws: (fn, ...args) => value.rejects(operationTarget(fn), ...args),
  doesNotThrow: (fn, ...args) => value.doesNotReject(operationTarget(fn), ...args),
})

operationTarget.from = Type => ({
  async from(source, fn, receiver) {
    const items = typeof source?.[Symbol.iterator] === 'function' ? source : Type.from(source)
    const callback = operationTarget(fn)
    const result = []
    for (const item of items) result.push(await callback.call(receiver, item, result.length))
    return result
  },
})

// 先收集已定义的元素，再稳定合并。比较失败时不提前改写源数组。
async function sortEntries(values, compare, copy) {
  const length = values.length
  let items = []
  let undefinedCount = 0
  for (let i = 0; i < length; i++) {
    if (!copy && !(i in values)) continue
    const value = values[i]
    if (value === undefined) undefinedCount++
    else items.push(value)
  }
  for (let width = 1; width < items.length; width *= 2) {
    const result = []
    for (let left = 0; left < items.length; left += width * 2) {
      const mid = Math.min(left + width, items.length)
      const end = Math.min(mid + width, items.length)
      let i = left
      let j = mid
      while (i < mid || j < end) {
        if (i === mid || (j < end && +(await compare(items[i], items[j])) > 0)) result.push(items[j++])
        else result.push(items[i++])
      }
    }
    items = result
  }
  const output = copy ? new Array(length) : values
  let index = 0
  for (const item of items) output[index++] = item
  while (undefinedCount-- > 0) output[index++] = undefined
  while (index < length) delete output[index++]
  return output
}

// 按数组原顺序执行需要宿主结果的同步回调。保留稀疏位置、短路和初始累加值语义。
operationTarget.array = values => new Proxy(Object.create(null), {
  get(_, name) {
    if (!Array.isArray(values) || values[name] !== Array.prototype[name]) {
      throw Object.assign(new Error('Expected a native Array method'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    return async (fn, ...args) => {
      fn = operationTarget(fn)
      if (name === 'sort' || name === 'toSorted') return sortEntries(values, fn, name === 'toSorted')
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
  // 未经调用点转译时也应先给出同步参数错误。保留操作标记，只有文件入口使用这些校验。
  const fileOperation = (name, task) => hostOperation(name + 'Sync', task, args => {
    validateFileCall(name, args)
    if (isStandardOutput(name, args[0])) return standardWrite(name, args)
    if (emptyPath(args[0])) checkEmptyLookup(name, args, true)
  })
  for (const name of paths) {
    const method = name + 'Sync'
    fs[method] = fileOperation(name, async (input, ...args) => {
      if (name === 'readFile' && args[0]?.buffer !== undefined) return bufferedHostRead(fs, input, args[0])
      if (name === 'readFile' && args[0]?.signal !== undefined) args[0] = { ...args[0], signal: undefined }
      if (name === 'writeFile' || name === 'appendFile') args[0] = fileData(args[0])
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
        if (name === 'opendir') throw directoryError(error, true)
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
  }, args => {
    try {
      validateFileCall('exists', args)
      if (emptyPath(args[0])) return false
    } catch {
      return false
    }
  })
  fs.openSync = fileOperation('open', async (...args) => (await io.open(...args)).fd)
  for (const [name, action] of Object.entries(handles)) {
    const method = name + 'Sync'
    fs[method] = fileOperation(name, async (fd, ...args) => {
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
