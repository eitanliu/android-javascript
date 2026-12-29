const assert = require('node:assert/strict')
const v8 = require('node:v8')
const { startupSnapshot } = v8
assert.equal(v8.setFlagsFromString(''), undefined)
for (const flags of [undefined, null, 1, false, {}]) {
  assert.throws(() => v8.setFlagsFromString(flags), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.equal(require('v8').startupSnapshot, startupSnapshot)
assert.equal((await import('node:v8')).startupSnapshot, startupSnapshot)
assert.equal(Object.getPrototypeOf(startupSnapshot), Object.prototype)

// 普通执行状态使用数值字节。即使脱离命名空间调用也不依赖接收者。
const { isBuildingSnapshot } = startupSnapshot
assert.equal(isBuildingSnapshot.length, 0)
assert.equal(isBuildingSnapshot.name, 'isBuildingSnapshot')
assert.equal(isBuildingSnapshot(), 0)
assert.equal(isBuildingSnapshot.call(null), 0)

// 即使参数无效也应报告当前没有构建快照，不能先校验、保存或执行注册的函数。
const code = 'ERR_NOT_BUILDING_SNAPSHOT'
const message = 'Operation cannot be invoked when not building startup snapshot'
let invoked = false
function callback() {
  invoked = true
}
for (const name of ['addDeserializeCallback', 'addSerializeCallback', 'setDeserializeMainFunction']) {
  const descriptor = Object.getOwnPropertyDescriptor(startupSnapshot, name)
  assert.ok(descriptor.enumerable && descriptor.configurable && descriptor.writable)
  const register = descriptor.value
  assert.equal(register.length, 2)
  assert.equal(register.name, name)
  for (const args of [[], [null], [callback, { value: 42 }]]) {
    assert.throws(() => register(...args), error => {
      assert.ok(error instanceof Error)
      assert.equal(error.constructor, Error)
      assert.equal(error.name, 'Error')
      assert.equal(error.code, code)
      assert.equal(error.message, message)
      assert.equal(String(error), 'Error [' + code + ']: ' + message)
      const stack = error.stack
      assert.equal(stack.split('\n')[0], String(error))
      assert.equal(error.stack, stack)
      assert.deepEqual(Object.keys(error), ['code'])
      return true
    })
  }
}
assert.throws(() => startupSnapshot.addDeserializeCallback(callback), error => {
  error.stack = 'application stack'
  assert.equal(error.stack, 'application stack')
  return error.code === code
})
await new Promise(resolve => setImmediate(resolve))
assert.equal(invoked, false)
assert.equal(isBuildingSnapshot(), 0)
'ok'
