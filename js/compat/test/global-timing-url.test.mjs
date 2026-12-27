import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectGlobalMembers, validateGlobalVerification } from '../global-members.mjs'
import { globalTimingUrlCases } from '../global-timing-url-cases.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite } from '../protocol.mjs'

// 用锁定版本的全局原型检查登记范围。可写访问器必须分别断言读取和写入。
test('globalTimingAndUrlMembersExerciseOriginalReceivers', async () => {
  const names = Object.getOwnPropertyNames(globalThis).filter(name => /^(Performance|URL)/.test(name))
  const { records, unavailable } = inspectGlobalMembers(names)
  assert.deepEqual(unavailable, [])
  const cases = globalTimingUrlCases()
  for (const sample of cases) {
    validateGlobalVerification(sample, records)
    assert.deepEqual(sample.modules, ['global'])
    assert.deepEqual(sample.apis, Object.keys(sample.globalVerificationTypes))
    assert.doesNotMatch(sample.source, /require\(['"]node:(?:url|perf_hooks)['"]\)/)
  }
  for (const [path, shape] of Object.entries(records)) {
    const types = cases.map(item => item.globalVerificationTypes['global.' + path])
    if (shape.get) assert.ok(types.includes('getter'), path)
    if (shape.set) assert.ok(types.includes('setter'), path)
    if (shape.kind === 'function') assert.ok(types.includes('call') || types.includes('event'), path)
    else if (shape.kind !== 'accessor') assert.ok(types.includes('value'), path)
  }
  for (const row of await executeSuite(new NodeReferenceAdapter(), cases)) {
    assert.equal(row.status, 'pass', row.id + ' ' + row.error?.message)
    assert.equal(row.value, 'ok')
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
  }
})
