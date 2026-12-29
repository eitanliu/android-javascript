const assert = require('node:assert/strict')
const vm = require('node:vm')

// 别名、不可枚举属性和包装值分别保留，跨上下文检查不依赖构造器身份。
const text = Object('A😀中')
Object.defineProperty(text, 'valueOf', { value: 42 })
text.self = text
const sandbox = vm.createContext({ text, alias: text })
assert.equal(vm.runInContext('text === alias && text.self === text', sandbox), true)
assert.equal(vm.runInContext('text.valueOf', sandbox), 42)
assert.equal(vm.runInContext('text.length', sandbox), 4)
assert.equal(vm.runInContext('text[3]', sandbox), '中')
assert.equal(vm.runInContext('text.extra = 7; alias', sandbox), text)
assert.equal(text.extra, 7)
assert.equal(Object.getOwnPropertyDescriptor(text, '0').writable, false)

// 数字包装保留负零、非有限值，BigInt 在传输时不经双精度转换。
const boxes = vm.runInNewContext(`
  const name = Object('ok')
  ;[name, name, Object(-0), Object(NaN), Object(Infinity), Object(false), Object(9007199254740993n)]
`)
assert.equal(boxes[0], boxes[1])
assert.equal(String.prototype.valueOf.call(boxes[0]), 'ok')
assert.ok(Object.is(Number.prototype.valueOf.call(boxes[2]), -0))
assert.ok(Number.isNaN(Number.prototype.valueOf.call(boxes[3])))
assert.equal(Number.prototype.valueOf.call(boxes[4]), Infinity)
assert.equal(Boolean.prototype.valueOf.call(boxes[5]), false)
assert.equal(BigInt.prototype.valueOf.call(boxes[6]), 9007199254740993n)
'ok'
