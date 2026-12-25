import { CryptoKey } from './web-keys'
import { KeyObject } from './keys'

// 每个 isolate 有独立的代理和模块登记表。检查时只查身份，撤销后的代理也不会触发陷阱。
const proxies = new WeakSet()
const namespaces = new WeakSet()

export function markNamespace(value) {
  namespaces.add(value)
  return value
}

function trackProxies() {
  const NativeProxy = globalThis.Proxy
  const revocable = new NativeProxy(NativeProxy.revocable, {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args)
      proxies.add(result.proxy)
      return result
    },
  })
  Object.defineProperty(NativeProxy, 'revocable', { value: revocable })
  globalThis.Proxy = new NativeProxy(NativeProxy, {
    construct(target, args, newTarget) {
      const result = Reflect.construct(target, args, newTarget)
      proxies.add(result)
      return result
    },
  })
}

const typedName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get
const typedArrays = [
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
  'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
]

// 通过内建访问器检查内部槽，跨上下文实例无需共享原型，也不能靠伪造 toStringTag 通过。
function branded(operation) {
  return value => {
    if (value === null || typeof value !== 'object' || proxies.has(value)) return false
    try {
      Reflect.apply(operation, value, [])
      return true
    } catch {
      return false
    }
  }
}

function getter(Type, name) {
  return branded(Object.getOwnPropertyDescriptor(Type.prototype, name).get)
}

// 迭代器不能调用 next 来试探类型，Promise 也不能调用 then 来测试，否则会丢失元素或消耗拒绝。
function prototypeTag(value) {
  if (value == null || proxies.has(value)) return
  let prototype = Object.getPrototypeOf(value)
  while (prototype && !proxies.has(prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, Symbol.toStringTag)
    if (descriptor) return descriptor.value
    prototype = Object.getPrototypeOf(prototype)
  }
}

function ordinaryTag(value, tag) {
  return value !== null && typeof value === 'object' && !proxies.has(value) &&
    !(Symbol.toStringTag in value) && Object.prototype.toString.call(value) === tag
}

export function utilityTypes() {
  trackProxies()
  const boxed = {
    isBigIntObject: branded(BigInt.prototype.valueOf),
    isBooleanObject: branded(Boolean.prototype.valueOf),
    isNumberObject: branded(Number.prototype.valueOf),
    isStringObject: branded(String.prototype.valueOf),
    isSymbolObject: branded(Symbol.prototype.valueOf),
  }
  const checks = Object.values(boxed)
  const arrayBuffer = getter(ArrayBuffer, 'byteLength')
  const sharedBuffer = typeof SharedArrayBuffer === 'function' ? getter(SharedArrayBuffer, 'byteLength') : () => false
  const predicates = {
    isArgumentsObject: value => ordinaryTag(value, '[object Arguments]'),
    isArrayBuffer: arrayBuffer,
    isAsyncFunction: value => typeof value === 'function' && ['AsyncFunction', 'AsyncGeneratorFunction'].includes(prototypeTag(value)),
    ...boxed,
    isDate: branded(Date.prototype.getTime),
    // 系统会话不向脚本提供 V8 External 对象。
    isExternal: () => false,
    isGeneratorFunction: value => typeof value === 'function' && ['GeneratorFunction', 'AsyncGeneratorFunction'].includes(prototypeTag(value)),
    isGeneratorObject: value => ['Generator', 'AsyncGenerator'].includes(prototypeTag(value)),
    isMap: getter(Map, 'size'),
    isMapIterator: value => prototypeTag(value) === 'Map Iterator',
    isModuleNamespaceObject: value => namespaces.has(value),
    isNativeError: Error.isError ? value => Error.isError(value) : value => ordinaryTag(value, '[object Error]'),
    isPromise: value => prototypeTag(value) === 'Promise',
    isProxy: value => proxies.has(value),
    isRegExp: getter(RegExp, 'source'),
    isSet: getter(Set, 'size'),
    isSetIterator: value => prototypeTag(value) === 'Set Iterator',
    isSharedArrayBuffer: sharedBuffer,
    isWeakMap: branded(WeakMap.prototype.has),
    isWeakSet: branded(WeakSet.prototype.has),
    isAnyArrayBuffer: value => arrayBuffer(value) || sharedBuffer(value),
    isBoxedPrimitive: value => checks.some(check => check(value)),
  }
  const types = {}
  for (const [name, test] of Object.entries(predicates)) {
    types[name] = {
      [name](value = undefined) {
        return test(value)
      },
    }[name]
  }
  types.isArrayBufferView = ArrayBuffer.isView
  types.isDataView = getter(DataView, 'buffer')
  types.isTypedArray = value => typedName.call(value) !== undefined
  for (const name of typedArrays) {
    types['is' + name] = value => typedName.call(value) === name
  }
  Object.defineProperties(types, {
    isKeyObject: { value: getter(KeyObject, 'type'), enumerable: true },
    isCryptoKey: { value: getter(CryptoKey, 'type'), enumerable: true },
  })
  for (const [name, test] of Object.entries(types)) {
    if (test !== ArrayBuffer.isView && test.name !== name) Object.defineProperty(test, 'name', { value: name })
  }
  return types
}
