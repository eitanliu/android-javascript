const assert = require('node:assert/strict')
const vm = require('node:vm')
const context = vm.createContext({})
Object.defineProperty(context, 'locked', { value: 3, enumerable: true, configurable: true })

// 同一脚本重复执行时，var 与函数声明会提升，不能因子引擎使用 eval 而变成可删除的属性。
const counter = new vm.Script(`
  var n = (n || 0) + 1
  result = current()
  function current() { return this === globalThis ? n : -1 }
  result
`)
assert.equal(counter.runInContext(context), 1)
assert.equal(counter.runInContext(context), 2)
assert.equal(context.n, 2)
assert.equal(vm.runInContext('delete n', context), false)
assert.equal(vm.runInContext('delete current', context), false)
assert.equal(vm.runInContext('current()', context), 2)
assert.equal(vm.runInContext('delete result', context), true)

// 顶层词法变量长期保留。普通函数、表达式和解构默认值在普通脚本中遵守非严格赋值规则。
const scope = new vm.Script(`
  const before = hoisted()
  let base = (unqualified = 20)
  const assigned = (locked = 40)
  const { step = (implicitStep = 2) } = {}
  const getter = function () { return this === globalThis }
  const arrow = () => this === globalThis
  var plus = function (v) { return this === globalThis ? v + base : -1 }
  function hoisted() { return this === globalThis }
  function increase() { changed = true; return base += step }
  class Current { value() { return base } }
  if (!before || !getter() || !arrow()) throw Error('ordinary function this')
  JSON.stringify([getter.name, arrow.name, plus.name, assigned, locked, plus(step)])
`)
assert.deepEqual(JSON.parse(scope.runInContext(context)), ['getter', 'arrow', 'plus', 40, 3, 22])
assert.equal(context.unqualified, 20)
assert.equal(context.implicitStep, 2)
assert.equal(context.locked, 3)
assert.equal(Object.hasOwn(context, 'base'), false)
assert.equal(vm.runInContext('increase()', context), 22)
assert.equal(context.changed, true)
assert.equal(vm.runInContext('new Current().value()', context), 22)
let duplicate
try {
  scope.runInContext(context)
} catch (error) {
  duplicate = error.name
}
assert.equal(duplicate, 'SyntaxError')
assert.equal(vm.runInContext('base', context), 22)

// 显式严格脚本不能创建未声明的全局变量，但异常前的变更需要写回。
let failure
try {
  vm.runInContext('"use strict"; function strictThis() { return this }; base += 1; visible = 4', context)
} catch (error) {
  failure = error.name
}
assert.equal(failure, 'ReferenceError')
assert.equal(Object.hasOwn(context, 'visible'), false)
assert.equal(vm.runInContext('strictThis() === undefined', context), true)
assert.equal(vm.runInContext('base', context), 23)
assert.equal(vm.runInNewContext('typeof base'), 'undefined')

// 解释器首行、模板和尾注释都保留普通脚本语义。删除沙箱属性不应删除子上下文的全局 var。
const other = vm.createContext({})
const source = '#!/usr/bin/env node\r\nlet factor = 2; var total = twice(20); function twice(n) { return n * factor }\n' +
  '`count // ${total}` // end'
assert.equal(vm.runInContext(source, other), 'count // 40')
assert.equal(delete other.total, true)
assert.equal(vm.runInContext('total', other), 40)
assert.equal(Object.hasOwn(other, 'total'), false)
let message
try {
  vm.runInContext('total += factor; throw new Error(`count ${total}`) // last', other)
} catch (error) {
  message = error.message
}
assert.equal(message, 'count 42')
assert.equal(other.total, 42)
'ok'
