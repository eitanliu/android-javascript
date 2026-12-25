import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ecosystemCases } from '../ecosystem.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'

// 不把导入成功计成场景通过，也不把包的自有测试套件标成已经运行。
test('lockedPackagesHaveSeparateImportBasicAndScenarioChecks', async () => {
  const cases = await ecosystemCases()
  validateCases(cases)
  const packages = cases.filter(item => item.category === 'npm')
  assert.equal(packages.length, 12)
  for (const name of ['ms', 'semver', 'dayjs', 'lodash-es']) {
    const checks = packages.filter(item => item.packageName === name)
    assert.deepEqual(checks.map(item => item.level), ['import', 'basic', 'scenario'])
    assert.equal(new Set(checks.map(item => item.packageVersion)).size, 1)
    assert.ok(checks.every(item => item.npm && item.id.includes(name + '@' + item.packageVersion)))
  }
})

// 检查原生参考执行器实际执行并返回结果，涵盖夹具清理、子进程拒绝、二进制、流、取消和 Worker。
test('ecosystemReferenceExercisesBehavior', async () => {
  const cases = await ecosystemCases()
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const [index, row] of results.entries()) {
    assert.equal(row.status, 'pass', row.id + ' ' + (row.error?.message ?? row.stderr))
    assert.equal(row.exitCode, cases[index].expectedExit ?? 0)
    if (cases[index].level === 'import') assert.equal(row.value, cases[index].packageVersion)
  }
  const read = id => JSON.parse(results.find(row => row.id === id).value)
  const scenario = name => read(cases.find(item => item.packageName === name && item.level === 'scenario').id)
  assert.equal(scenario('ms').at(-1), '2024-03-01T01:29:30.000Z')
  assert.deepEqual(scenario('semver'), ['1.10.0', ['1.9.1', '1.10.0']])
  assert.deepEqual(scenario('dayjs'), ['2024-01-31', '2024-02-29 15:00', 41761])
  assert.deepEqual(scenario('lodash-es'), [['a', 5], ['b', 9]])
  assert.deepEqual(read('platform/files-rename'), ['0080ff0a', 2, [255, 10], false])
  assert.deepEqual(read('integration/memory-fixtures'), ['0080ff0a2a', 4, false])
  assert.deepEqual(read('platform/files-watch-close'), [true, '样本.bin', 5])
  assert.deepEqual(read('platform/process-inputs'), [['a b', '中文'], '示例', false])
  assert.deepEqual(read('platform/denied-child'), Array(4).fill(['ERR_ACCESS_DENIED', 'ChildProcess', 'node-compat-missing-command']))
  assert.deepEqual(read('platform/worker-directory'), ['0080ff0a'])
  assert.deepEqual(read('integration/worker-transfer'), [0, 'Uint8Array', 42, 255])
  assert.deepEqual(read('integration/loopback-dispose'), [
    ['net', '127.0.0.1', true, 1, null],
    ['http', '127.0.0.1', true, 2, 'ERR_SERVER_NOT_RUNNING'],
    ['dgram', '127.0.0.1', true, 1, null],
  ])
  assert.deepEqual(read('integration/stream-pipeline'), ['ABÉ', true])
  const rejected = ['rejected', 'AbortError', 'ABORT_ERR']
  assert.deepEqual(read('integration/abort-event-and-timer'), [0, rejected, rejected])
})
