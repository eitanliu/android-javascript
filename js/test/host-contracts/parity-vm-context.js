const assert = require('node:assert/strict')
const vm = require('node:vm')
const { createContext, isContext, runInContext } = vm

// 上下文标记同步可见，首次执行前不需要向子引擎传递任何宿主对象。
const record = { n: 1, remove: true }
record.self = record
const source = { first: record, second: record, delta: 2, disposable: 3 }
assert.equal(isContext(source), false)
const context = createContext(source, { name: 'shared-state', origin: 'https://example.test' })
assert.equal(context, source)
assert.equal(isContext(context), true)
assert.equal(vm.createContext(context), context)
assert.throws(() => vm.isContext(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => createContext({}, { name: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => createContext({}, { microtaskMode: 'always' }), { code: 'ERR_INVALID_ARG_VALUE' })

globalThis.vmParentProbe = 42
try {
  const check = runInContext('typeof vmParentProbe + ":" + typeof process + ":" + typeof require', context)
  assert.equal(check, 'undefined:undefined:undefined')
  const output = vm.runInContext(`
    let serial = 3
    const stable = first
    delete first.remove
    delete globalThis.disposable
    first.n += delta
    globalThis.nested = { items: [first, second] }
    nested.self = nested
    nested
  `, context)
  assert.equal(output, context.nested)
  assert.equal(output.self, output)
  assert.equal(output.items[0], record)
  assert.equal(output.items[0], output.items[1])
  assert.equal(record.self, record)
  assert.equal(record.n, 3)
  assert.equal('remove' in record, false)
  assert.equal('disposable' in source, false)
  assert.equal('serial' in source, false)

  // 相同脚本跨上下文使用时保持各自的全局及词法状态。
  record.n = 8
  source.delta = 5
  delete source.second
  const script = new vm.Script('serial += delta; stable.n + serial', { filename: 'counter.js' })
  assert.equal(script.runInContext(context), 16)
  assert.equal(script.runInContext(context), 21)
  assert.equal(runInContext('typeof second', context), 'undefined')
  assert.equal(runInContext('stable === first && first === nested.items[1]', context), true)
  const other = { delta: 1, stable: { n: 9 }, serial: 0 }
  assert.equal(script.runInNewContext(other), 10)
  assert.equal(other.serial, 1)
  assert.equal(isContext(other), true)
  const created = vm.createScript('first.n += 1; first')
  assert.equal(created.runInContext(context), record)
  assert.equal(record.n, 9)
  assert.equal(vm.runInNewContext('typeof serial'), 'undefined')
  assert.equal(vm.runInNewContext('this === globalThis'), true)
  assert.equal(vm.runInNewContext('const n = 41; n + 1'), 42)

  // JS 异常之前的可见写入不能被回滚，超时不影响父会话和其它上下文。
  let failure
  try {
    vm.runInContext('first.n = 11; throw new RangeError("context error")', context)
  } catch (error) {
    failure = error
  }
  assert.equal(failure.name, 'RangeError')
  assert.equal(failure.message, 'context error')
  assert.equal(record.n, 11)
  let invalid
  try {
    vm.runInContext('1', {})
  } catch (error) {
    invalid = error.code
  }
  assert.equal(invalid, 'ERR_INVALID_ARG_TYPE')
  let timeout
  try {
    vm.runInNewContext('for (;;) {}', {}, { timeout: 30 })
  } catch (error) {
    timeout = error.code
  }
  assert.equal(timeout, 'ERR_SCRIPT_EXECUTION_TIMEOUT')
  assert.equal(vm.runInContext('serial + first.n', context), 24)
  assert.equal(globalThis.vmParentProbe, 42)
} finally {
  delete globalThis.vmParentProbe
}
'ok'
