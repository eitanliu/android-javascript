function readOnly(target, key) {
  Object.defineProperty(target, key, { writable: false, configurable: false })
}

function constantTable(values, mutable) {
  Object.setPrototypeOf(values, null)
  for (const key of Object.keys(values)) {
    if (key !== mutable) readOnly(values, key)
  }
  return values
}

// 模块和常量绑定共享同一个表。Node 的数值字段只读，但除信号表和顶层常量外仍可添加自定义字段。
function constantGroups({ constants, fs, os, zlib, crypto, buffer }) {
  Object.freeze(constants)
  for (const owner of [fs, os, zlib, crypto, buffer]) readOnly(owner, 'constants')
  for (const key of Object.keys(buffer.constants)) readOnly(buffer.constants, key)
  Object.setPrototypeOf(os.constants, null)
  readOnly(os.constants, 'UV_UDP_REUSEADDR')
  for (const key of ['dlopen', 'errno', 'signals', 'priority']) constantTable(os.constants[key])
  Object.freeze(os.constants.signals)
  const { trace, internal } = NODE_BINDING_CONSTANTS
  return Object.assign(Object.create(null), {
    os: os.constants,
    fs: constantTable(fs.constants),
    crypto: constantTable(crypto.constants, 'defaultCipherList'),
    zlib: constantTable(zlib.constants),
    trace: constantTable(trace),
    internal: constantTable(internal),
  })
}

// 运行库依赖会话原件，不经脚本的 require、模块替身或用户改写后的全局对象。
export let sessionBuiltin

// 仅复用公开 JS 能力，不解析宿主对象、不返回原生句柄或内部模块源码。
export function bindings(builtins, readBuiltin) {
  sessionBuiltin = readBuiltin
  const { buffer, util } = builtins
  const groups = constantGroups(builtins)
  const predicates = [
    'isArrayBuffer', 'isAsyncFunction', 'isDate', 'isExternal', 'isMap', 'isMapIterator', 'isNativeError',
    'isPromise', 'isRegExp', 'isSet', 'isSetIterator', 'isAnyArrayBuffer', 'isArrayBufferView', 'isDataView',
    'isTypedArray', 'isUint8Array',
  ]
  const types = Object.fromEntries(predicates.filter(key => typeof util.types[key] === 'function')
    .map(key => [key, util.types[key]]))
  const uv = {
    errname: util.getSystemErrorName,
    getErrorMap: util.getSystemErrorMap,
    getErrorMessage: util.getSystemErrorMessage,
  }
  for (const [code, [name]] of util.getSystemErrorMap()) uv['UV_' + name] = code
  const binary = {
    atob: buffer.atob,
    btoa: buffer.btoa,
    kMaxLength: buffer.kMaxLength,
    kStringMaxLength: buffer.kStringMaxLength,
    compare: buffer.Buffer.compare,
    byteLengthUtf8: text => buffer.Buffer.byteLength(text, 'utf8'),
    isUtf8: buffer.isUtf8,
    isAscii: buffer.isAscii,
  }
  return name => {
    switch (String(name)) {
      case 'util': return { ...types }
      case 'uv': return uv
      case 'buffer': return binary
      case 'constants': return groups
      default: throw new Error('No such module: ' + name)
    }
  }
}
