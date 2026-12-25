const assert = require('node:assert/strict')
const test = require('node:test')
const { snapshot } = test
assert.equal(snapshot, test.snapshot)
assert.equal(Object.getPrototypeOf(snapshot), null)
assert.deepEqual(Object.keys(snapshot), ['setDefaultSnapshotSerializers', 'setResolveSnapshotPath'])
assert.equal(Object.getOwnPropertyDescriptor(test, 'snapshot').set, undefined)

// 设置阶段只校验函数，不应读取文件或执行序列化器。
let calls = 0
assert.equal(snapshot.setResolveSnapshotPath(file => {
  calls++
  return file + '.snapshot'
}), undefined)
assert.equal(snapshot.setDefaultSnapshotSerializers([value => {
  calls++
  return JSON.stringify(value, null, 2)
}]), undefined)
assert.equal(calls, 0)
assert.throws(() => snapshot.setResolveSnapshotPath(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => snapshot.setDefaultSnapshotSerializers({}), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => snapshot.setDefaultSnapshotSerializers([String, null]), {
  code: 'ERR_INVALID_ARG_TYPE',
  message: /"serializers\[1\]" argument must be of type function/,
})
'ok'
