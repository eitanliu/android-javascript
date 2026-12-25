const assert = require('node:assert/strict')
const util = require('node:util')
const types = require('node:util/types')
const { Blob, File, SlowBuffer } = require('node:buffer')
const namespace = await import('node:util/types')

// ESM 与 CommonJS 使用同一组类型检查函数，伪造的标签和冻结对象不等于模块命名空间。
assert.equal(types, util.types)
assert.equal(namespace.default, types)
assert.equal(types.isModuleNamespaceObject(namespace), true)
assert.equal(types.isModuleNamespaceObject(Object.freeze({ __proto__: null, [Symbol.toStringTag]: 'Module' })), false)
for (const name of ['isProxy', 'isExternal', 'isModuleNamespaceObject', 'isArgumentsObject', 'isNativeError', 'isPromise']) {
  assert.equal(namespace[name], types[name])
  assert.equal(types[name].length, 0)
  assert.equal(types[name](), false)
}
for (const name of ['isKeyObject', 'isCryptoKey']) {
  const d = Object.getOwnPropertyDescriptor(types, name)
  assert.ok(d.enumerable && !d.configurable && !d.writable)
}
assert.equal(types.isCryptoKey(Object.create(CryptoKey.prototype)), false)
assert.equal(types.isKeyObject(Object.create(require('node:crypto').KeyObject.prototype)), false)

// 判断代理时不读取目标，不碰 getter，也不消费迭代器或给 Promise 注册回调。
let reads = 0
const proxy = new Proxy(new Map(), {
  get() { reads++ },
  getPrototypeOf() { reads++ },
  has() { reads++ },
})
assert.ok(types.isProxy(proxy))
assert.equal(types.isMap(proxy), false)
assert.equal(types.isPromise(proxy), false)
assert.equal(reads, 0)
const revocable = Proxy.revocable({}, {})
revocable.revoke()
assert.equal(types.isProxy(revocable.proxy), true)
assert.equal(types.isProxy(Proxy), false)
assert.equal(types.isProxy(Proxy.revocable), false)
assert.throws(() => Proxy({}, {}), TypeError)
assert.equal(Proxy.length, 2)
assert.equal(Proxy.revocable.length, 2)
assert.equal(types.isPromise({ then() {}, catch() {} }), false)
assert.equal(types.isPromise({ [Symbol.toStringTag]: 'Promise' }), false)
assert.equal(types.isPromise(Promise.resolve()), true)
assert.equal(types.isArgumentsObject((function () { return arguments })()), true)
assert.equal(types.isAsyncFunction(async function* () {}), true)
assert.equal(types.isGeneratorFunction(async function* () {}), true)
assert.equal(types.isGeneratorObject((async function* () {})()), true)
const iterator = new Map([['k', 2]]).entries()
assert.equal(types.isMapIterator(iterator), true)
assert.deepEqual(iterator.next().value, ['k', 2])
for (const [name, value] of [
  ['Date', new Date(0)], ['Map', new Map()], ['Set', new Set()], ['RegExp', /a/],
  ['NumberObject', Object(4)], ['Uint8Array', new Uint8Array(1)], ['DataView', new DataView(new ArrayBuffer(1))],
]) {
  const check = types['is' + name]
  assert.equal(check({ [Symbol.toStringTag]: name }), false)
  Object.defineProperty(value, Symbol.toStringTag, { value: 'custom' })
  assert.equal(check(value), true)
}

// 构造器、弃用入口和自定义断言子类继承原生基类。
assert.equal(Object.getPrototypeOf(assert.AssertionError), Error)
assert.equal(Object.getPrototypeOf(assert.AssertionError.prototype), Error.prototype)
class Failure extends assert.AssertionError {}
const failure = new Failure({ message: 'test' })
assert.ok(failure instanceof Failure && failure instanceof Error)
assert.equal(failure.message, 'test')
assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(SlowBuffer)), Uint8Array)
assert.equal(Object.getPrototypeOf(SlowBuffer).prototype, SlowBuffer.prototype)
for (const Type of [util.TextEncoder, util.TextDecoder, Blob, File]) {
  const d = Object.getOwnPropertyDescriptor(Type.prototype, Symbol.toStringTag)
  assert.equal(d.value, Type.name)
  assert.ok(!d.enumerable && !d.writable && d.configurable)
}

assert.equal(util.MIMEType.length, 1)
assert.equal(Object.getPrototypeOf(util.MIMEType.prototype), Object.prototype)
const mime = new util.MIMEType('Text/HTML; Charset=UTF-8')
mime.type = 'Application'
mime.subtype = 'JSON'
assert.equal(mime.toString(), 'application/json;charset=UTF-8')
assert.equal(mime.params.entries, mime.params[Symbol.iterator])
assert.throws(() => new util.MIMEType('invalid'), { code: 'ERR_INVALID_MIME_SYNTAX' })
assert.throws(() => mime.params.set('bad key', 'value'), { code: 'ERR_INVALID_MIME_SYNTAX' })
assert.equal(util.debuglog.length, 2)
assert.equal(util.debug, util.debuglog)
assert.equal(util.styleText.length, 3)
assert.equal(util.styleText('#abc', 'value', { validateStream: false }), '\x1b[38;2;170;187;204mvalue\x1b[39m')
assert.equal(util.styleText('none', 'value', { validateStream: false }), 'value')
assert.throws(() => util.styleText('red', 1), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
