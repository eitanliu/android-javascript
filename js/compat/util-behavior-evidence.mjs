// 只登记契约实际调用的入口。util.types 和 util/types 由脚本分别取值，不能根据别名关系推算。
const shared = [
  'isArrayBuffer', 'isBigIntObject', 'isBooleanObject', 'isSetIterator', 'isSharedArrayBuffer',
  'isStringObject', 'isSymbolObject', 'isWeakMap', 'isWeakSet', 'isAnyArrayBuffer', 'isBoxedPrimitive',
]
const qualified = [
  'isArgumentsObject', 'isAsyncFunction', 'isDate', 'isExternal', 'isGeneratorFunction',
  'isGeneratorObject', 'isMap', 'isMapIterator', 'isModuleNamespaceObject', 'isNativeError',
  'isNumberObject', 'isPromise', 'isProxy', 'isRegExp', 'isSet',
]

export const utilEvidence = {
  'parity-util-predicates': {
    // isExternal 只核验普通对象及伪造标签的反例。
    ...Object.fromEntries([...shared, ...qualified].map(name => ['node:util.types.' + name, 'call'])),
    ...Object.fromEntries(shared.map(name => ['node:util/types.' + name, 'call'])),
  },
  'parity-util-aliases': {
    'node:util.isArray': 'call',
    'node:sys.isArray': 'call',
    'node:util.types.isRegExp': 'call',
    'node:util/types.isDate': 'call',
    'node:trace_events.createTracing': 'call',
    'node:trace_events.getEnabledCategories': 'call',
    'node:stream/web.WritableStream': 'constructor',
    'node:stream/web.WritableStream.prototype.abort': 'call',
    'node:stream/web.WritableStreamDefaultController.prototype.signal': 'getter',
    'node:sys.debug': 'call',
    'node:sys.debuglog': 'call',
    'node:util.debug': 'call',
    'node:util.debuglog': 'call',
    'node:sys.styleText': 'call',
    'node:sys.MIMEType': 'constructor',
    'node:sys.MIMEType.prototype.type': 'setter',
    'node:sys.MIMEType.prototype.subtype': 'setter',
    'node:sys.MIMEType.prototype.essence': 'getter',
    'node:sys.MIMEType.prototype.toString': 'call',
    ...Object.fromEntries(['util', 'sys'].flatMap(module => ['TextEncoder', 'TextDecoder'].map(type =>
      ['node:' + module + '.' + type + '.prototype[Symbol.toStringTag]', 'value']))),
  },
  'parity-assertion-stack': Object.fromEntries(['node:assert', 'node:assert/strict'].flatMap(module => [
    [module + '.AssertionError.captureStackTrace', 'call'],
    [module + '.AssertionError.prepareStackTrace', 'call'],
    [module + '.AssertionError.isError', 'call'],
    [module + '.AssertionError.stackTraceLimit', 'value'],
    [module + '.AssertionError.prototype.name', 'value'],
    [module + '.AssertionError.prototype.message', 'value'],
  ])),
}
