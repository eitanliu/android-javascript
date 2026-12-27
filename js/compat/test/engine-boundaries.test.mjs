import assert from 'node:assert/strict'
import test from 'node:test'
import { auditApis } from '../audit.mjs'
import { engineBoundaryCases } from '../engine-boundaries.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { executeSuite, validateCases } from '../protocol.mjs'

const cases = engineBoundaryCases()
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// 每个能力独立比较，不把缺失、拒绝或名称存在登记为正常调用成功。
test('engineBoundaryPlanKeepsEvidenceSeparate', () => {
  validateCases(cases)
  assert.equal(new Set(cases.flatMap(item => item.apis)).size, 23)
  for (const item of cases) {
    assert.equal(item.category, 'boundary')
    assert.equal(item.apis.length, 1)
    assert.equal(item.verifiedApis, undefined)
    assert.ok(item.platformReason)
    assert.doesNotMatch(item.apis[0], /\.(takeCoverage|stopCoverage|promiseHooks)$/)
  }
})

// 不输出统计数值或缓存内容。Worker 错误仅在退出以后检查。
test('engineBoundaryChecksLockedNode', async () => {
  const rows = await executeSuite(new NodeReferenceAdapter(), cases)
  for (const [index, row] of rows.entries()) {
    assert.equal(row.status, 'pass', row.id + ' ' + row.error?.message)
    assert.equal(row.stdout, '')
    assert.equal(row.stderr, '')
    const value = JSON.parse(row.value)
    assert.equal(value.available, true, row.id)
    assert.ok(Object.keys(value).every(key => ['available', 'check', 'code'].includes(key)))
    if (cases[index].modules[0] === 'node:worker_threads') assert.equal(value.code, 'ERR_WORKER_NOT_RUNNING')
    if (['invalidOptions', 'invalidPath', 'invalidConstructor', 'invalidFlags'].includes(value.check)) {
      assert.equal(value.code, 'ERR_INVALID_ARG_TYPE')
    }
    if (value.check === 'invalidLimit') assert.equal(value.code, 'ERR_OUT_OF_RANGE')
    if (value.check === 'invalidMode') assert.equal(value.code, 'ERR_INVALID_ARG_VALUE')
  }
})

// 没有导出的运行时只记录状态，不接触 getter、运行示例脚本或创建 Worker。
test('engineBoundaryDoesNotCallMissingOrSensitiveEntries', async () => {
  const trap = () => assert.fail('unexpected access')
  for (const item of cases) {
    const execute = new AsyncFunction('require', item.source)
    const unavailable = await execute(() => ({}))
    assert.equal(unavailable.available, false)
    if (unavailable.check !== 'presence') continue
    const probe = { setFlagsFromString: trap, startCpuProfile: trap, GCProfiler: { prototype: { start: trap } } }
    const observed = await execute(name => name === 'node:assert/strict' ? assert : probe)
    if (item.modules[0] === 'node:v8') assert.equal(observed.available, true)
  }
  const script = cases.find(item => item.apis[0] === 'node:vm.Script.prototype.createCachedData')
  const execute = new AsyncFunction('require', script.source)
  class Base { get createCachedData() { return trap() } }
  class Script extends Base {}
  const exposed = await execute(name => name === 'node:vm' ? { Script } : assert)
  assert.deepEqual(exposed, { available: true, kind: 'accessor', check: 'presence' })
  const accessor = await execute(() => ({ get Script() { trap() } }))
  assert.equal(accessor.kind, 'accessor')
})

// 两条边界独立复核。未锁定的版本不调用设置函数，结果中不保留源码或缓存字节。
test('engineBoundaryUsesOnlyInvalidFlagsAndLocalCache', async () => {
  const selected = ['node:v8.setFlagsFromString', 'node:vm.Script.prototype.createCachedData']
    .map(id => cases.find(item => item.apis[0] === id))
  const execute = new AsyncFunction('require', selected[0].source)
  const attempts = []
  function simulate(version, platform = 'linux', name = 'node') {
    const flags = value => {
      attempts.push(value)
      throw Object.assign(new TypeError('Invalid flags'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    return execute(module => {
      if (module === 'node:process') return { version, release: { name }, platform }
      if (module === 'node:v8') return { setFlagsFromString: flags }
      return assert
    })
  }
  assert.equal((await simulate('unreviewed')).check, 'presence')
  assert.equal((await simulate('v24.24.0', 'android')).check, 'presence')
  assert.equal((await simulate('', 'android', 'unreviewed')).check, 'presence')
  assert.deepEqual(attempts, [])
  assert.equal((await simulate('v24.24.0')).check, 'invalidFlags')
  assert.equal((await simulate('', 'android', 'android-javascript')).check, 'invalidFlags')
  assert.deepEqual(attempts, [null, null])
  const results = await executeSuite(new NodeReferenceAdapter(), selected)
  for (const result of results) {
    assert.equal(result.status, 'pass', result.error?.message)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
  assert.deepEqual(results.map(row => JSON.parse(row.value)), [
    { available: true, check: 'invalidFlags', code: 'ERR_INVALID_ARG_TYPE' },
    { available: true, check: 'cacheRoundTrip' },
  ])
})

// 边界实测能解释运行条件，不能改变已缺失路径或改变审计的正向调用分母。
test('engineBoundaryReportsDoNotUpgradeMissingApis', () => {
  const tests = cases.map(item => ({
    ...item, status: 'PLATFORM_LIMITED', reference: { status: 'pass' }, target: { status: 'pass' },
  }))
  const apis = Object.fromEntries(cases.map(item => [item.apis[0], {
    module: item.modules[0], status: 'MISSING', differences: [], reference: { kind: 'function' }, target: null,
  }]))
  const report = { metadata: { platform: 'android' }, modules: {}, apis, tests }
  const audit = auditApis({ report, boundaries: tests.filter(item => item.category === 'boundary') })
  assert.equal(audit.summary.observedBoundaries, 23)
  assert.equal(audit.summary.shape.MISSING, 23)
  assert.equal(audit.summary.evidence.none, 23)
})
