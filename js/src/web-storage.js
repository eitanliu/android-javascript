import { failure } from './platform-operations'
import { constructorNames } from './properties'
import { DOMException } from './dom-exception'

const stores = new WeakMap()

// Node 24 按键和值占用的 UTF-16 字节数计算 Web Storage 的 10 MiB 配额。
const quota = 10 * 1024 * 1024

function storage(receiver, method, count, required) {
  const state = stores.get(receiver)
  if (!state) throw new TypeError('Illegal invocation')
  if (count < required) {
    const message = "Failed to execute '" + method + "' on 'Storage': " + required +
      (required === 1 ? ' argument required' : ' arguments required')
    throw Object.assign(new TypeError(message), { code: 'ERR_MISSING_ARGS' })
  }
  return state
}

// 与锁定版在小端平台的键顺序一致，先比较每个 UTF-16 码元的低字节，再比较高字节。
function compareKeys(left, right) {
  const length = Math.min(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const a = left.charCodeAt(i)
    const b = right.charCodeAt(i)
    if (a !== b) return (a & 255) - (b & 255) || a - b
  }
  return left.length - right.length
}

function keys(state) {
  return state.ordered ??= [...state.values.keys()].sort(compareKeys)
}

function write(state, name, value) {
  const text = ''.concat(value)
  const previous = state.values.get(name)
  const size = state.used + 2 * (text.length + (previous === undefined ? name.length : -previous.length))
  if (size > quota) throw new DOMException('Setting the value exceeded the quota', 'QuotaExceededError')
  if (previous === undefined) state.ordered = undefined
  state.values.set(name, text)
  state.used = size
  state.update?.(name)
}

function remove(state, name) {
  const value = state.values.get(name)
  if (value !== undefined) {
    state.used -= 2 * (name.length + value.length)
    state.values.delete(name)
    state.ordered = undefined
    state.update?.(name)
  }
}

function Storage() {
  throw Object.assign(new Error('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
}

constructorNames({ Storage })
Storage.prototype = Object.defineProperty({
  get length() {
    return storage(this).values.size
  },
  clear() {
    const state = storage(this)
    state.values.clear()
    state.ordered = undefined
    state.used = 0
    state.update?.()
  },
  getItem() {
    const state = storage(this, 'getItem', arguments.length, 1)
    return state.values.get(''.concat(arguments[0])) ?? null
  },
  key() {
    const state = storage(this, 'key', arguments.length, 1)
    const index = +arguments[0] >>> 0
    return keys(state)[index] ?? null
  },
  removeItem() {
    const state = storage(this, 'removeItem', arguments.length, 1)
    remove(state, ''.concat(arguments[0]))
  },
  setItem() {
    const state = storage(this, 'setItem', arguments.length, 2)
    write(state, ''.concat(arguments[0]), arguments[1])
  },
}, 'constructor', { value: Storage, writable: true, configurable: true })
Object.defineProperty(Storage.prototype, 'length', { configurable: false })
Object.defineProperty(Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get, 'name', { value: '' })

// 只有属性访问经过索引转换。getItem 和 setItem 始终按原字符串处理键。
function namedKey(name) {
  const index = name >>> 0
  return index !== 0xffffffff && String(index) === name ? String(index | 0) : name
}

function createStorage(state = { values: new Map(), used: 0 }) {
  const symbols = new Map()
  function assign(name, value) {
    if (typeof name === 'symbol') {
      if (value === null) symbols.delete(name)
      else symbols.set(name, value)
    } else write(state, namedKey(name), value)
    return true
  }
  // 原型名同样可以存入，但不能遮蔽方法和 length。符号属性不计入存储条数。
  const proxy = new Proxy(Object.create(Storage.prototype), {
    get(target, name, receiver) {
      if (name in target) return Reflect.get(target, name, receiver)
      return typeof name === 'symbol' ? symbols.get(name) : state.values.get(namedKey(name))
    },
    set(target, name, value) {
      return assign(name, value)
    },
    has(target, name) {
      return name in target || (typeof name === 'symbol' ? symbols.has(name) : state.values.has(namedKey(name)))
    },
    ownKeys() {
      return keys(state)
    },
    getOwnPropertyDescriptor(target, name) {
      if (name in target) return
      const symbol = typeof name === 'symbol'
      const entries = symbol ? symbols : state.values
      const key = symbol ? name : namedKey(name)
      if (entries.has(key)) {
        return { value: entries.get(key), writable: true, enumerable: true, configurable: true }
      }
    },
    deleteProperty(target, name) {
      if (typeof name === 'symbol') symbols.delete(name)
      else remove(state, namedKey(name))
      return true
    },
    defineProperty(target, name, descriptor) {
      if (descriptor.configurable === false) return false
      if (Object.hasOwn(descriptor, 'value')) assign(name, descriptor.value)
      return true
    },
    preventExtensions() {
      return false
    },
  })
  stores.set(proxy, state)
  return proxy
}

// 仅由显式启用实验选项的会话调用。脚本和 Worker 不能自行指定宿主文件。
export function installWebStorage(local) {
  const process = globalThis.process
  let warned = false
  function warn() {
    if (warned) return
    warned = true
    process.emitWarning('Web Storage is an experimental feature and might change at any time', 'ExperimentalWarning')
  }
  function setConstructor(value) {
    Object.defineProperty(globalThis, 'Storage', { value, writable: true, enumerable: false, configurable: true })
  }
  Object.defineProperty(globalThis, 'Storage', {
    configurable: true,
    get() {
      warn()
      setConstructor(Storage)
      return Storage
    },
    set: setConstructor,
  })
  for (const name of ['sessionStorage', 'localStorage']) {
    let value
    let initialized = false
    const access = {
      get [name]() {
        if (!initialized) {
          warn()
          if (name === 'localStorage' && !local) {
            throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
              "The argument '--localstorage-file' is an invalid localStorage location. Received ''")
          }
          value = createStorage(name === 'localStorage' ? local : undefined)
          initialized = true
        }
        return value
      },
      set [name](replacement) {
        value = replacement
        initialized = true
      },
    }
    Object.defineProperty(globalThis, name, Object.getOwnPropertyDescriptor(access, name))
  }
}
