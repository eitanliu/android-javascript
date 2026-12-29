import assert from 'node:assert/strict'
import test from 'node:test'
import { globalMemberCases } from '../global-cases.mjs'
import { validateGlobalVerification } from '../global-members.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { webSocketModeCases } from '../websocket-modes.mjs'

// 对照本次参考进程的实际全局清单。计划完整只说明每个入口有对应断言，行为是否匹配仍由两端独立运行决定。
test('globalMembersHaveExplicitChecksOnTheirOwnReceivers', async () => {
  const cases = [...globalMemberCases(), ...webSocketModeCases()]
  validateCases(cases)
  const result = await executeSuite(new NodeReferenceAdapter(), reflectionCases([]))
  const snapshot = mergeReflection(result)
  assert.deepEqual(snapshot.errors, [])
  const { records, unavailable } = snapshot.globalMembers
  assert.deepEqual(unavailable, [])
  const covered = new Set()
  for (const item of cases) {
    validateGlobalVerification(item, records)
    for (const path of Object.keys(item.globalVerificationTypes ?? {})) covered.add(path)
  }
  assert.deepEqual(covered, new Set(Object.keys(records).map(name => 'global.' + name)))
})
