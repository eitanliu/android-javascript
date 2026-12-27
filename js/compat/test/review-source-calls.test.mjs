import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { sourceCallCases } from '../review-source-calls.mjs'

// 保留资料路径与实际行为的关联，不把未注册的路径增加到默认反射清单或核验分母。
test('sourceCallsStayOutsideReflection', async () => {
  const cases = sourceCallCases()
  const paths = cases.flatMap(row => row.apis)
  assert.deepEqual(new Set(paths), new Set([
    'node:punycode.ucs2.decode', 'node:punycode.ucs2.encode', 'node:util._extend', 'node:test.assert.register',
    'node:test.snapshot.setResolveSnapshotPath', 'node:test.snapshot.setDefaultSnapshotSerializers',
    'node:test.TestContext.prototype.runOnly', 'node:test.TestContext.prototype.tags', 'node:test.TestContext.prototype.workerId',
  ]))
  for (const row of cases) {
    assert.equal(row.verifiedApis, undefined)
    assert.equal(row.verificationTypes, undefined)
  }
  const probes = reflectionCases(['node:punycode', 'node:util', 'node:test'])
  const results = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(results)
  assert.deepEqual(reference.errors, [])
  for (const id of paths) assert.equal(Object.hasOwn(reference.apis, id), false, id)
  const samples = results.slice(probes.length)
  for (const row of samples) {
    assert.equal(row.status, 'pass', row.id + ' ' + row.error?.message)
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
  assert.equal(samples.find(row => row.id.endsWith('register-context')).value, 'first, second')
  assert.equal(samples.find(row => row.id.endsWith('path-serialization')).value, 'format')
})
