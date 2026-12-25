const assert = require('node:assert/strict')
const util = require('node:util')
const direct = require('node:util/types')
const namespace = await import('node:util/types')

// 两个公开入口分别调用。装箱对象、原始值和仅有同名原型的对象不能混淆。
for (const api of [util.types, direct]) {
  const plain = new ArrayBuffer(8)
  const shared = new SharedArrayBuffer(8)
  const view = new Uint8Array(plain)
  assert.equal(api.isArrayBuffer(plain), true)
  assert.equal(api.isArrayBuffer(shared), false)
  assert.equal(api.isArrayBuffer(view), false)
  assert.equal(api.isSharedArrayBuffer(shared), true)
  assert.equal(api.isSharedArrayBuffer(plain), false)
  assert.equal(api.isSharedArrayBuffer(new Uint8Array(shared)), false)
  assert.equal(api.isAnyArrayBuffer(shared), true)
  assert.equal(api.isAnyArrayBuffer(plain), true)
  assert.equal(api.isAnyArrayBuffer(view), false)
  for (const [key, primitive] of [
    ['isBigIntObject', 9n], ['isBooleanObject', false], ['isStringObject', 'value'], ['isSymbolObject', Symbol('value')],
  ]) {
    const box = Object(primitive)
    assert.equal(api[key](box), true, key)
    assert.equal(api[key](primitive), false, key)
    assert.equal(api[key](Object.create(Object.getPrototypeOf(box))), false, key)
    assert.equal(api.isBoxedPrimitive(box), true)
    assert.equal(api.isBoxedPrimitive(primitive), false)
  }
  assert.equal(api.isBoxedPrimitive(new Date(0)), false)
  const weakKey = {}
  const weakMap = new WeakMap([[weakKey, 42]])
  const weakSet = new WeakSet([weakKey])
  assert.equal(api.isWeakMap(weakMap), true)
  assert.equal(api.isWeakMap(weakSet), false)
  assert.equal(api.isWeakSet(weakSet), true)
  assert.equal(api.isWeakSet(weakMap), false)
  const setIterator = new Set(['first', 'next']).values()
  assert.equal(api.isSetIterator(setIterator), true)
  assert.equal(api.isSetIterator(new Map().keys()), false)
  assert.equal(setIterator.next().value, 'first')
}

// 检查不应消费迭代器、读取代理陷阱或订阅 Promise。
const iterator = new Map([['first', 9]]).entries()
assert.equal(util.types.isMapIterator(iterator), true)
assert.equal(util.types.isMapIterator(new Set().values()), false)
assert.deepEqual(iterator.next().value, ['first', 9])
function* sequence() {
  yield 42
}
const generator = sequence()
assert.equal(util.types.isGeneratorFunction(sequence), true)
assert.equal(util.types.isGeneratorFunction(async function* () {}), true)
assert.equal(util.types.isGeneratorFunction(async () => 1), false)
assert.equal(util.types.isGeneratorObject(generator), true)
assert.equal(util.types.isGeneratorObject(sequence), false)
assert.equal(generator.next().value, 42)
assert.equal(util.types.isAsyncFunction(async () => true), true)
assert.equal(util.types.isAsyncFunction(async function* () {}), true)
assert.equal(util.types.isAsyncFunction(sequence), false)
// bind 会生成普通包装函数。改变原型、借用原型和继承伪造标签也不能改变函数种类。
for (const [key, fn] of [['isAsyncFunction', async () => 42], ['isGeneratorFunction', function* () {}]]) {
  assert.equal(util.types[key](fn.bind(null)), false)
  assert.equal(util.types[key](Object.setPrototypeOf(function () {}, Object.getPrototypeOf(fn))), false)
  assert.equal(util.types[key](Object.setPrototypeOf(fn, null)), true)
}
assert.equal(util.types.isAsyncFunction({ async() {} }.async), false)
assert.equal(util.types.isAsyncFunction(async => async), false)
assert.equal(util.types.isAsyncFunction(async (value = (() => 3)()) => value), true)
for (const [key, tag] of [
  ['isGeneratorObject', 'Generator'], ['isPromise', 'Promise'],
  ['isMapIterator', 'Map Iterator'], ['isSetIterator', 'Set Iterator'],
]) {
  assert.equal(util.types[key](Object.create({ [Symbol.toStringTag]: tag })), false)
}
assert.equal(util.types.isArgumentsObject((function () { return arguments })(1)), true)
assert.equal(util.types.isArgumentsObject({ 0: 1, length: 1 }), false)
assert.equal(util.types.isModuleNamespaceObject(namespace), true)
assert.equal(util.types.isModuleNamespaceObject(direct), false)
assert.equal(util.types.isModuleNamespaceObject({ [Symbol.toStringTag]: 'Module' }), false)
const promise = Promise.resolve(1)
Object.defineProperty(promise, 'then', { get() { throw Error('unexpected then lookup') } })
assert.equal(util.types.isPromise(promise), true)
assert.equal(util.types.isPromise({ then() {} }), false)
const wrapped = Proxy.revocable(new Set(), {
  get() { throw Error('unexpected get') },
  getPrototypeOf() { throw Error('unexpected getPrototypeOf') },
})
assert.equal(util.types.isProxy(wrapped.proxy), true)
assert.equal(util.types.isSet(wrapped.proxy), false)
wrapped.revoke()
assert.equal(util.types.isProxy(wrapped.proxy), true)
assert.equal(util.types.isProxy(new Set()), false)

for (const [key, value, imitation] of [
  ['isDate', new Date(NaN), Object.create(Date.prototype)],
  ['isNumberObject', Object(0), 0],
  ['isMap', new Map(), Object.create(Map.prototype)],
  ['isSet', new Set(), Object.create(Set.prototype)],
  ['isRegExp', /item/gi, Object.create(RegExp.prototype)],
  ['isNativeError', new TypeError('input'), Object.create(TypeError.prototype)],
]) {
  assert.equal(util.types[key](value), true, key)
  assert.equal(util.types[key](imitation), false, key)
}
// 系统会话没有可由 JS 创建的 V8 External，验证普通对象和伪造标签的拒绝路径。
assert.equal(util.types.isExternal(new ArrayBuffer(1)), false)
assert.equal(util.types.isExternal({ [Symbol.toStringTag]: 'External' }), false)
'ok'
