const assert = require('node:assert/strict')
const vm = require('node:vm')
const context = vm.createContext({ total: 1 })
const other = vm.createContext({ total: 90, Function: 'local' })
vm.runInContext('let hidden = 10', context)
const options = { filename: 'compiled.js', parsingContext: context }
assert.equal(vm.compileFunction.name, 'compileFunction')
assert.equal(vm.compileFunction.length, 2)

// 编译时不执行函数体，调用时使用指定上下文的全局和持久词法绑定。
const add = vm.compileFunction('total += value; return total + hidden++', ['value'], options)
assert.equal(add.name, '')
assert.equal(add.length, 1)
assert.equal(context.total, 1)
assert.equal(add(2), 13)
assert.equal(add(4), 18)
assert.equal(vm.runInContext('hidden', context), 12)
assert.equal(context.total, 7)
const isolated = vm.compileFunction('return [total, typeof hidden, typeof require, Function].join(",")', [], {
  parsingContext: other,
})
assert.equal(isolated(), '90,undefined,undefined,local')

// 返回的函数保留闭包、同一对象的别名及调用方修改，扩展作用域和 this 的变更也需要回写。
const scope = { step: 2 }
const create = vm.compileFunction(`
  let calls = 0
  return function advance(delta) {
    state.n += step + delta
    this.count = ++calls
    return state
  }
`, ['state'], { parsingContext: context, contextExtensions: [scope] })
const state = { n: 3 }
const owner = {}
const advance = create(state)
assert.equal(advance.name, 'advance')
assert.equal(advance.length, 1)
assert.equal(advance.call(owner, 4), state)
assert.equal(state.n, 9)
assert.equal(owner.count, 1)
state.n = 1
scope.step = 6
const bound = advance.bind(owner, 2)
assert.equal(bound(), state)
assert.equal(owner.count, 2)
assert.equal(state.n, 9)
assert.equal(Reflect.apply(advance, owner, [1]), state)
assert.equal(state.n, 16)
assert.equal(owner.count, 3)
const self = vm.compileFunction('return function again() { return again }', [], options)()
assert.equal(self(), self)

// 编译失败和运行失败分别报告，抛错前的变更对下一次调用仍可见。
let syntax
try {
  vm.compileFunction('return )', [], options)
} catch (error) {
  syntax = error.name
}
assert.equal(syntax, 'SyntaxError')
const fail = vm.compileFunction('total++; x.value = total; throw new RangeError("failed")', ['x'], options)
let failure
try {
  fail(state)
} catch (error) {
  failure = [error.name, error.message]
}
assert.deepEqual(failure, ['RangeError', 'failed'])
assert.equal(state.value, 8)
assert.equal(context.total, 8)
assert.equal(add(1), 21)
'ok'
