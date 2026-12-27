import { tokenizer } from 'acorn'
import { CryptoKey } from './web-keys'
import { KeyObject } from './keys'

// 每个 isolate 有独立的代理和模块登记表。检查时只查身份，撤销后的代理也不会触发陷阱。
const proxies = new WeakSet()
const namespaces = new WeakSet()

export function markNamespace(value) {
  namespaces.add(value)
  return value
}

export function isNamespace(value) {
  return namespaces.has(value)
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

// 通过当前会话的内建原型识别，不能读取用户标签、消费迭代器或给 Promise 注册处理器。
function inherited(...prototypes) {
  return value => {
    if (value === null || typeof value !== 'object') return false
    while (value && !proxies.has(value)) {
      value = Object.getPrototypeOf(value)
      if (prototypes.includes(value)) return true
    }
    return false
  }
}

// bind 和修改原型都不会改变函数自身的语法种类。只检查函数开头的词法单元，不执行函数体。
const sourceOf = Function.prototype.toString
const functionKinds = new WeakMap()
function functionKind(value) {
  if (typeof value !== 'function' || proxies.has(value)) return
  if (functionKinds.has(value)) return functionKinds.get(value)
  const source = Reflect.apply(sourceOf, value, [])
  const tokens = tokenizer(source, { ecmaVersion: 'latest' })
  const next = () => tokens.getToken().type.label
  const head = tokens.getToken()
  let async = head.type.label === 'name' && head.value === 'async'
  let token = async ? next() : head.type.label
  if (async && token === '(') {
    // async(x) {} 是名为 async 的普通方法，async (x) => x 才是异步函数。
    let depth = 1
    while (depth) {
      const item = next()
      if (item === 'eof') return
      if (item === '(') depth++
      if (item === ')') depth--
    }
    async = next() === '=>'
  } else if (token === '=>') async = false
  if (token === 'function') token = next()
  const kind = { async, generator: token === '*' }
  functionKinds.set(value, kind)
  return kind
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
    isAsyncFunction: value => functionKind(value)?.async === true,
    ...boxed,
    isDate: branded(Date.prototype.getTime),
    // 系统会话不向脚本提供 V8 External 对象。
    isExternal: () => false,
    isGeneratorFunction: value => functionKind(value)?.generator === true,
    isGeneratorObject: inherited(Object.getPrototypeOf(function* () {}.prototype), Object.getPrototypeOf(async function* () {}.prototype)),
    isMap: getter(Map, 'size'),
    isMapIterator: inherited(Object.getPrototypeOf(new Map().entries())),
    isModuleNamespaceObject: isNamespace,
    isNativeError: Error.isError ? value => Error.isError(value) : value => ordinaryTag(value, '[object Error]'),
    isPromise: inherited(Promise.prototype),
    isProxy: value => proxies.has(value),
    isRegExp: getter(RegExp, 'source'),
    isSet: getter(Set, 'size'),
    isSetIterator: inherited(Object.getPrototypeOf(new Set().values())),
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
