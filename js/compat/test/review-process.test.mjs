import assert from 'node:assert/strict'
import test from 'node:test'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'
import { mergeReflection, reflectionCases } from '../reflect.mjs'
import { processReviewCases } from '../review-process.mjs'

// 权限与正常退出边界独立于宿主资源测试。信号 0 只在当前临时进程查询。
test('processReviewUsesOnlyIsolatedSessions', () => {
  const cases = processReviewCases()
  validateCases(cases)
  for (const item of cases) {
    assert.equal(item.mode, undefined)
    assert.deepEqual(item.verifiedApis, Object.keys(item.verificationTypes))
    for (const name of ['abort', 'execve', 'dlopen', 'setuid', 'setgid', 'setgroups']) {
      assert.equal(item.verificationTypes['node:process.' + name], undefined)
    }
    if (item.verificationTypes['node:process.kill']) {
      assert.equal(item.verifiedBranches['node:process.kill'], 'self-pid-signal-zero')
      assert.match(item.source, /proc\.kill\(proc\.pid, 0\)/)
    }
  }
  const exits = cases.filter(item => item.expectedExit !== undefined)
  assert.equal(exits.length, 2)
  for (const item of exits) {
    assert.equal(item.expectedExit, 0)
    assert.match(item.source, /^process\.(?:reallyExit|exit)\(0\)/)
  }
})

// 原生基线逐条验证公开属性路径和真实脚本行为。退出样本由外层控制器确认退出状态。
test('processReviewMatchesNode', async () => {
  const probes = reflectionCases(['node:process'])
  const cases = processReviewCases()
  const results = await executeSuite(new NodeReferenceAdapter(), [...probes, ...cases])
  const reference = mergeReflection(results)
  assert.deepEqual(reference.errors, [])
  for (const [index, item] of cases.entries()) {
    for (const key of item.verifiedApis) assert.ok(Object.hasOwn(reference.apis, key), key)
    const result = results[probes.length + index]
    assert.equal(result.status, 'pass', item.id + ' ' + result.error?.message)
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
    if (item.expectedExit === undefined) assert.equal(result.value, 'ok')
  }
})
