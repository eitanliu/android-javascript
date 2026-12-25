import { copyBlob, isFileBlob } from './blob'
import { isModule, moduleSource, restoreModule } from './wasm-modules'

const marked = new WeakSet()
const untransferable = new WeakSet()
const controllers = new WeakMap()
const nativeClone = globalThis.structuredClone
const errorTypes = new Map([Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError]
  .map(Type => [Type.name, Type]))

function invalidType() {
  throw Object.assign(new TypeError('Expected an AbortSignal or transferable object'), { code: 'ERR_INVALID_ARG_TYPE' })
}

function cloneError() {
  const message = 'The object could not be cloned'
  throw typeof DOMException === 'function'
    ? new DOMException(message, 'DataCloneError')
    : Object.assign(new Error(message), { code: 25, name: 'DataCloneError' })
}

export function markAsUntransferable(value) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) untransferable.add(value)
}

export function isMarkedAsUntransferable(value) {
  return untransferable.has(value)
}

// 小 Buffer 共用底层分配，分离任一视图的后备区会同时破坏邻居。
export function protectTransfers() {
  for (const name of ['transfer', 'transferToFixedLength']) {
    const original = ArrayBuffer.prototype[name]
    if (!original) continue
    ArrayBuffer.prototype[name] = {
      [name](...args) {
        if (untransferable.has(this)) throw new TypeError('ArrayBuffer is not detachable and could not be cloned.')
        return Reflect.apply(original, this, args)
      },
    }[name]
  }
}

export function transferableAbortSignal(signal) {
  if (!(signal instanceof AbortSignal)) invalidType()
  marked.add(signal)
  return signal
}

export function transferableAbortController() {
  const controller = new AbortController()
  transferableAbortSignal(controller.signal)
  return controller
}

// 只实现当前会话内的转移。源信号仍可复用，每个接收者独立获得取消原因的副本。
function forward(signal, target) {
  const ref = typeof WeakRef === 'function' ? new WeakRef(target) : { deref: () => target }
  signal.addEventListener('abort', () => {
    const receiver = ref.deref()
    if (!receiver) return
    const reason = clone(signal.reason)
    setImmediate(() => receiver.abort(reason))
  }, { once: true })
}

function clone(input, options) {
  const transfers = new Set()
  for (const item of options?.transfer ?? []) {
    if (item == null || typeof item !== 'object') invalidType()
    if (transfers.has(item) || untransferable.has(item)) cloneError()
    if (item instanceof Blob) cloneError()
    if (!marked.has(item) && !(item instanceof ArrayBuffer && typeof item.transfer === 'function' && !item.detached)) cloneError()
    transfers.add(item)
  }
  const seen = new Map()
  const subscribe = []
  function copy(value) {
    if (typeof value === 'function' || typeof value === 'symbol') cloneError()
    if (value == null || typeof value !== 'object') return value
    if (seen.has(value)) return seen.get(value)
    let target
    if (marked.has(value)) {
      if (!transfers.has(value)) cloneError()
      const controller = transferableAbortController()
      target = controller.signal
      controllers.set(target, controller)
      seen.set(value, target)
      if (value.aborted) controller.abort(copy(value.reason))
      else subscribe.push(() => forward(value, controller))
    } else if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
      // 没有引擎原生 clone 的环境保留同一个本地后备区，不能切片为独立数据。
      target = value
    } else if (isModule(value)) {
      target = restoreModule(moduleSource(value))
    } else if (value instanceof File) {
      target = new File([value], value.name, { type: value.type, lastModified: value.lastModified })
    } else if (value instanceof Blob) {
      if (isFileBlob(value)) {
        throw Object.assign(new TypeError('Invalid state: File-backed Blobs are not cloneable'), {
          code: 'ERR_INVALID_STATE',
        })
      }
      target = copyBlob(value)
    } else if (value instanceof ArrayBuffer) {
      if (value.detached) cloneError()
      target = value.slice(0)
    } else if (ArrayBuffer.isView(value)) {
      const buffer = copy(value.buffer)
      if (value instanceof DataView) target = new DataView(buffer, value.byteOffset, value.byteLength)
      else {
        const Type = Buffer.isBuffer(value) ? Uint8Array : value.constructor
        target = new Type(buffer, value.byteOffset, value.length)
      }
    } else if (value instanceof Date) target = new Date(value.getTime())
    else if (value instanceof RegExp) target = new RegExp(value.source, value.flags)
    else if (value instanceof Map) {
      target = new Map()
      seen.set(value, target)
      for (const [key, item] of value) target.set(copy(key), copy(item))
    } else if (value instanceof Set) {
      target = new Set()
      seen.set(value, target)
      for (const item of value) target.add(copy(item))
    } else if (typeof DOMException === 'function' && value instanceof DOMException) {
      target = new DOMException(value.message, value.name)
    } else if (value instanceof Error) {
      const Type = errorTypes.get(value.name) ?? Error
      target = new Type(value.message)
      seen.set(value, target)
      target.stack = value.stack
      if (Object.hasOwn(value, 'cause')) Object.defineProperty(target, 'cause', {
        value: copy(value.cause), writable: true, configurable: true,
      })
      if (value.name === 'AbortError' || value.name === 'TimeoutError') {
        target.name = value.name
        target.code = value.code
      }
    } else if (value instanceof WeakMap || value instanceof WeakSet || value instanceof Promise) cloneError()
    else {
      target = Array.isArray(value) ? new Array(value.length) : {}
      seen.set(value, target)
      for (const name of Object.keys(value)) {
        Object.defineProperty(target, name, { value: copy(value[name]), configurable: true, writable: true, enumerable: true })
      }
    }
    seen.set(value, target)
    return target
  }
  const result = copy(input)
  for (const item of transfers) if (item instanceof ArrayBuffer) item.transfer()
  for (const connect of subscribe) connect()
  return result
}

export function structuredClone(value, options) {
  if (options?.transfer?.some?.(isMarkedAsUntransferable)) cloneError()
  if (nativeClone && !marked.has(value) && !options?.transfer?.some?.(item => marked.has(item))) {
    return nativeClone(value, options)
  }
  return clone(value, options)
}
