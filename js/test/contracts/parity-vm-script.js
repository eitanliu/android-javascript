const assert = require('node:assert/strict')
const vm = require('node:vm')
assert.equal(vm, require('vm'))
assert.equal(vm.Script, (await import('node:vm')).Script)
assert.equal(vm.Script.name, 'Script')
assert.ok(Object.isFrozen(vm.constants))
assert.equal(Object.getPrototypeOf(vm.constants), null)
for (const key of ['DONT_CONTEXTIFY', 'USE_MAIN_CONTEXT_DEFAULT_LOADER']) {
  assert.equal(typeof vm.constants[key], 'symbol')
}

// 编译不执行；运行可以读写当前全局，但看不到调用方的局部变量。
const localOnly = 'local'
globalThis.vmSequence = 4
try {
  const script = vm.createScript('++globalThis.vmSequence; vmSequence * 2\n//# sourceURL=sample.js\n//# sourceMappingURL=sample.js.map')
  assert.ok(script instanceof vm.Script)
  assert.equal(script.sourceURL, 'sample.js')
  assert.equal(script.sourceMapURL, 'sample.js.map')
  assert.equal(globalThis.vmSequence, 4)
  assert.equal(script.runInThisContext(), 10)
  assert.equal(script.runInThisContext(), 12)
  assert.equal(vm.runInThisContext('typeof localOnly'), 'undefined')
  assert.equal(vm.runInThisContext('this'), globalThis)
  assert.equal(vm.runInThisContext(42), 42)
  assert.equal(await vm.runInThisContext('Promise.resolve(42)'), 42)
  assert.throws(() => vm.runInThisContext('throw new RangeError("vm")'), RangeError)
  assert.throws(() => new vm.Script('return 42'), SyntaxError)
  assert.throws(() => new vm.Script('let = ;'), SyntaxError)
  assert.throws(() => new vm.Script('1', { filename: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => script.runInThisContext({ timeout: 0 }), { code: 'ERR_OUT_OF_RANGE' })
} finally {
  delete globalThis.vmSequence
}
const base = { value: 3 }
const active = { value: 4 }
const sum = vm.compileFunction('value += n; return this.offset + value', ['n'], { contextExtensions: [base, active] })
assert.equal(sum.call({ offset: 2 }, 5), 11)
assert.equal(active.value, 9)
assert.equal(base.value, 3)
assert.equal(sum.name, '')
assert.equal(sum.length, 1)
assert.equal(vm.compileFunction('return arguments[0] + 2')(3), 5)
assert.throws(() => vm.compileFunction(1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => vm.compileFunction('return 1', [5]), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
