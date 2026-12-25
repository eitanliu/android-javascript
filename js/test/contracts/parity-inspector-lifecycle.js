const assert = require('node:assert/strict')
const { Session } = require('node:inspector/promises')
const inspector = require('node:inspector')

// 对象引用只在所属连接中有效。空名称不代表一个可以整体释放的对象组。
const first = new Session()
const second = new Session()
first.connect()
second.connect()
const properties = (session, objectId) => session.post('Runtime.getProperties', { objectId, ownProperties: true })
const missing = { code: 'ERR_INSPECTOR_COMMAND', message: /Could not find object/ }
try {
  const { result: root } = await first.post('Runtime.evaluate', { expression: '({ value: 42 })' })
  const { result: ungrouped } = await first.post('Runtime.evaluate', { expression: '({ other: 7 })', objectGroup: '' })
  await first.post('Runtime.releaseObjectGroup', { objectGroup: '' })
  assert.equal((await properties(first, root.objectId)).result[0].value.value, 42)
  assert.equal((await properties(first, ungrouped.objectId)).result[0].value.value, 7)
  await assert.rejects(properties(second, root.objectId), missing)
  await first.post('Runtime.releaseObject', { objectId: root.objectId })
  await assert.rejects(properties(first, root.objectId), missing)

  const { result: parent } = await first.post('Runtime.evaluate', {
    expression: '({ item: { count: 1 } })', objectGroup: 'collection',
  })
  const { result: child } = await first.post('Runtime.callFunctionOn', {
    objectId: parent.objectId, functionDeclaration: 'function () { return this.item }',
  })
  await first.post('Runtime.releaseObjectGroup', { objectGroup: 'collection' })
  await assert.rejects(properties(first, parent.objectId), missing)
  await assert.rejects(properties(first, child.objectId), missing)
  await assert.rejects(first.post('Runtime.unknown'), { code: 'ERR_INSPECTOR_COMMAND', message: /-32601/ })
  assert.equal((await properties(first, ungrouped.objectId)).result[0].value.value, 7)

  first.disconnect()
  first.connect()
  await assert.rejects(properties(first, ungrouped.objectId), missing)
  const { result: current } = await first.post('Runtime.evaluate', { expression: '6 * 7' })
  assert.equal(current.value, 42)
} finally {
  first.disconnect()
  second.disconnect()
}

// 关闭期间未完成的异步命令只能结束一次，后续重新连接不接收旧结果。
const client = new inspector.Session()
client.connect()
const outcomes = []
try {
  const waiting = new Promise(resolve => {
    client.post('Runtime.evaluate', {
      expression: 'new Promise(resolve => { globalThis.finishInspectorCheck = resolve })',
      awaitPromise: true,
    }, error => {
      outcomes.push(error?.code)
      resolve()
    })
  })
  client.disconnect()
  await waiting
  client.connect()
  globalThis.finishInspectorCheck(12)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(outcomes, ['ERR_INSPECTOR_COMMAND'])
  const result = await new Promise((resolve, reject) => {
    client.post('Runtime.evaluate', { expression: '3 + 4' }, (error, response) =>
      error ? reject(error) : resolve(response.result.value))
  })
  assert.equal(result, 7)
} finally {
  delete globalThis.finishInspectorCheck
  client.disconnect()
}
'ok'
