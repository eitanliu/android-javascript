import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { sourceObjectCases } from '../source-objects.mjs'

// 四个入口各自创建接收者，实例字段只归入资料清单，不能把属性读取标为方法调用。
test('sourceObjectsUseFourIndependentReceivers', async () => {
  const cases = sourceObjectCases()
  const probes = reflectionCases(cases.flatMap(item => item.modules)).filter(item => item.id !== 'reflect/global')
  const rows = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(rows)
  assert.deepEqual(reference.errors, [])
  assert.equal(cases.length, 4)
  assert.equal(new Set(cases.flatMap(item => item.apis)).size, 24)
  for (const [index, item] of cases.entries()) {
    assert.equal(item.verifiedApis, undefined)
    assert.deepEqual(item.apis, Object.keys(item.sourceVerificationTypes))
    for (const path of item.apis) {
      assert.equal(item.sourceVerificationTypes[path], 'value')
      assert.equal(Object.hasOwn(reference.apis, path), false, path)
    }
    const row = rows[probes.length + index]
    assert.equal(row.status, 'pass', row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
})
