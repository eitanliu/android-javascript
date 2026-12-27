import assert from 'node:assert/strict'
import test from 'node:test'
import { miscReceiverCases } from '../misc-receivers.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'

// 直接检查六组资料的原始接收者，缺席字段与正向取值、调用分别计数。
test('miscReceiversDistinguishMissingInstanceNames', async () => {
  const cases = miscReceiverCases()
  const probes = reflectionCases(cases.flatMap(item => item.modules)).filter(test => test.id !== 'reflect/global')
  const rows = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(rows)
  assert.deepEqual(reference.errors, [])
  const names = cases.flatMap(item => item.apis)
  assert.equal(names.length, 32)
  assert.equal(new Set(names).size, names.length)
  const absent = []
  for (const [index, item] of cases.entries()) {
    const row = rows[probes.length + index]
    assert.equal(row.status, 'pass', row.id + ' ' + row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
    assert.equal(item.verifiedApis, undefined)
    assert.deepEqual(Object.keys(item.sourceVerificationTypes), item.apis)
    for (const path of item.apis) {
      assert.equal(Object.hasOwn(reference.apis, path), false, path)
      const type = item.sourceVerificationTypes[path]
      if (type === 'absent') absent.push(path)
      else assert.ok(['value', 'getter', 'call'].includes(type), path)
    }
  }
  assert.deepEqual(new Set(absent), new Set([
    'node:console.Console.prototype.Console', 'node:console.Console.prototype.profile',
    'node:console.Console.prototype.profileEnd', 'node:console.Console.prototype.timeStamp',
    'node:util.inspect.replDefaults', 'node:test.it.MockPropertyContext', 'node:test.test.MockPropertyContext',
  ]))
})
