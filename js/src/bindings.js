// 仅复用公开 JS 能力，不解析宿主对象、不返回原生句柄或内部模块源码。
export function bindings({ constants, fs, os, zlib, crypto, buffer, util }) {
  const table = values => Object.assign(Object.create(null), values)
  function select(pattern) {
    return Object.fromEntries(Object.entries(constants).filter(([key]) => pattern.test(key)))
  }
  const groups = table({
    fs: table({ ...select(/^(?:O_|S_I|UV_FS_|UV_DIRENT_|COPYFILE_)/), ...fs.constants }),
    os: table({ ...os.constants, ...select(/^UV_UDP_/), dlopen: table(select(/^RTLD_/)) }),
    crypto: Object.defineProperties(Object.create(null), Object.getOwnPropertyDescriptors(crypto.constants)),
    zlib: table(zlib.constants),
  })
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
