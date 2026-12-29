const assert = require('node:assert/strict')
const vm = require('node:vm')

// 父侧非枚举属性对子上下文可见，严格和普通赋值都遵循原有的只读标志。
const sandbox = {}
const prototype = Object.getPrototypeOf(sandbox)
Object.defineProperty(sandbox, 'hidden', { value: 'kept' })
const context = vm.createContext(sandbox)
assert.equal(vm.runInContext('hidden', context), 'kept')
assert.equal(vm.runInContext('Object.keys(this).includes("hidden")', context), false)
vm.runInContext('hidden = "ignored"', context)
assert.equal(context.hidden, 'kept')
let error
try {
  vm.runInContext('"use strict"; hidden = 0', context)
} catch (failure) {
  error = failure
}
assert.equal(error.name, 'TypeError')
assert.match(error.message, /hidden/)
assert.equal(vm.runInContext('hidden', context), 'kept')

// 每个描述符位独立变化，值相同也必须回写标志。使用字符串比较以避免跨域原型影响断言。
const nested = {}
context.nested = nested
const expected = []
for (let mask = 0; mask < 8; mask++) {
  const descriptor = {
    value: mask,
    writable: !!(mask & 1),
    enumerable: !!(mask & 2),
    configurable: !!(mask & 4),
  }
  expected.push(descriptor)
  Object.defineProperty(nested, 'p' + mask, descriptor)
}
const received = vm.runInContext(`
  const entries = []
  for (let i = 0; i < 8; i++) {
    const property = Object.getOwnPropertyDescriptor(nested, 'p' + i)
    entries.push(property)
    Object.defineProperty(globalThis, 'q' + i, property)
  }
  JSON.stringify(entries)
`, context)
assert.deepEqual(JSON.parse(received), expected)
for (let i = 0; i < 8; i++) assert.deepEqual(Object.getOwnPropertyDescriptor(context, 'q' + i), expected[i])
vm.runInContext(`
  Object.defineProperty(nested, 'p7', { value: 7, enumerable: false, writable: false })
  delete nested.p4
  delete globalThis.q5
  Object.defineProperty(this, '__proto__', { value: 42, configurable: true })
`, context)
assert.deepEqual(Object.getOwnPropertyDescriptor(nested, 'p7'), { ...expected[7], writable: false, enumerable: false })
assert.equal(Object.hasOwn(nested, 'p4'), false)
assert.equal(Object.hasOwn(context, 'q5'), false)
assert.equal(Object.getPrototypeOf(context), prototype)
assert.equal(Object.getOwnPropertyDescriptor(context, '__proto__').value, 42)
assert.equal(Object.hasOwn(context, 'JSON'), false)
assert.equal(Object.hasOwn(context, 'Object'), false)

// 不得触发继承的读写器；只读数组长度与正则 lastIndex 重复过桥也不应抛错。
let invoked = 0
const inherited = Object.create({
  get local() { invoked++; return 1 },
  set local(value) { invoked++ },
})
const values = Object.freeze([1, , 3])
const pattern = /x/g
Object.defineProperty(pattern, 'lastIndex', { value: 3, writable: false })
const other = vm.createContext(Object.assign(inherited, { values, pattern }))
vm.runInContext("Object.defineProperty(this, 'local', { value: 9, configurable: true })", other)
assert.equal(vm.runInContext('values.length + pattern.lastIndex + local', other), 15)
assert.equal(Object.getOwnPropertyDescriptor(other, 'local').value, 9)
assert.equal(invoked, 0)
assert.equal(1 in values, false)
assert.equal(other.values, values)
assert.equal(other.pattern, pattern)
'ok'
