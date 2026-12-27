import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { secondaryDeclarations, secondaryMemberCases } from '../secondary-members.mjs'

// 真实成员和重定位前的资料路径分别关联，只有默认反射已登记的接收者才能写入主清单。
test('secondaryMembersUseTheirActualReceiver', async () => {
  const cases = secondaryMemberCases()
  const probes = reflectionCases(cases.flatMap(item => item.modules)).filter(item => item.id !== 'reflect/global')
  const results = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(results)
  assert.deepEqual(reference.errors, [])
  for (const [id, declaration] of Object.entries(secondaryDeclarations)) {
    const sample = cases.find(item => item.id === id)
    assert.ok(sample, id)
    for (const name of Object.keys(declaration)) {
      assert.ok(sample.apis.includes(name), name)
      assert.equal(Object.hasOwn(reference.apis, name), false, name)
    }
  }
  for (const [index, sample] of cases.entries()) {
    assert.deepEqual(sample.verifiedApis, sample.apis.filter(path => Object.hasOwn(reference.apis, path)))
    const result = results[probes.length + index]
    assert.equal(result.status, 'pass', result.id + ' ' + result.error?.message)
    assert.equal(result.value, 'ok')
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
})
