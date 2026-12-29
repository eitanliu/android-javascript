import assert from 'node:assert/strict'
import test from 'node:test'
import { declarationReport } from '../declarations.mjs'

const metadata = { referenceVersion: 'v24.24.0' }

function inspect(paths, report = {}) {
  const apis = Object.fromEntries(paths.map(name => [name, { kind: 'property', sources: [] }]))
  return declarationReport({ apis: {}, tests: [], metadata, ...report }, { apis })
}

// 只有两侧都完成缺席断言才能记录缺席，不能由此增加实例调用或取值数。
test('absentMembershipIsNotAnOperation', () => {
  const path = 'node:stream.Readable.prototype.asIndexedPairs'
  const sample = {
    id: 'behavior/source-absence', category: 'behavior', apis: [path],
    sourceVerificationTypes: { [path]: 'absent' },
    status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' },
  }
  const data = inspect([path], { tests: [sample] })
  assert.equal(data.rows[0].outcome, 'absent')
  assert.deepEqual(data.summary.byOutcome, { absent: 1 })
  const missing = inspect([path], { tests: [{ ...sample, target: undefined }] })
  assert.equal(missing.rows[0].outcome, 'linked')
})

// 只读取报告登记标志。没有探针、两端标志冲突或已有执行记录时，不自动判定为本轮未执行。
test('registrationOnlyRequiresTheActualModuleMarker', () => {
  const paths = ['node:sqlite.DatabaseSync', 'node:sqlite.Session.prototype.close', 'node:sqlite.constants']
  const registry = { registrationOnly: true }
  const result = module => inspect(paths, { modules: { 'node:sqlite': module } })
  const data = result({ reference: registry, target: registry, behavior: { executed: 0 } })
  assert.equal(data.summary.byCategory.registrationOnly, paths.length)
  assert.equal(data.summary.byOutcome.registrationOnly, paths.length)
  for (const item of data.rows) {
    assert.equal(item.reflection, null)
    assert.equal(item.tests.length, 0)
    assert.match(item.role.route, /仅检查内置模块注册状态/)
  }
  assert.equal(result({}).summary.byOutcome.registrationOnly, undefined)
  assert.equal(result({ reference: registry, target: {} }).summary.byOutcome.registrationOnly, undefined)
  assert.equal(result({ reference: registry, target: registry, behavior: { executed: 1 } }).summary.byOutcome.registrationOnly, undefined)
})

// 工厂的存在或缺失只作为来源记录，不能代替句柄的实例、停止或释放操作。
test('profileFactoriesDoNotVerifyHandles', () => {
  for (const [type, factory, symbol] of [
    ['SyncCPUProfileHandle', 'node:v8.startCpuProfile', 'dispose'],
    ['CPUProfileHandle', 'node:worker_threads.Worker.prototype.startCpuProfile', 'asyncDispose'],
    ['HeapProfileHandle', 'node:worker_threads.Worker.prototype.startHeapProfile', 'asyncDispose'],
  ]) {
    const owner = 'node:v8.' + type
    const names = [owner, owner + '.prototype.stop', owner + '.prototype[Symbol.' + symbol + ']']
    for (const status of ['PASS', 'MISSING']) {
      const data = inspect(names, { apis: { [factory]: { status } } })
      assert.equal(data.summary.byOutcome.pending, 3)
      for (const row of data.rows) {
        assert.equal(row.category, 'factoryCandidate')
        assert.equal(row.role.factory, factory)
        assert.equal(row.role.factoryStatus, status)
        assert.equal(row.crossPath, null)
      }
    }
  }
})

// GC 专有旧字段与普通性能条目分开。实验接口的锁版资料差异不能跨版本沿用。
test('conditionalFieldsKeepTheOriginalEvidence', () => {
  const entry = 'node:perf_hooks.PerformanceNodeEntry.prototype.'
  const buffer = 'node:stream/iter.SyncShare.prototype.bufferSize'
  const data = inspect([entry + 'flags', entry + 'kind', entry + 'detail', buffer])
  assert.equal(data.summary.byOutcome.pending, 4)
  const find = id => data.rows.find(item => item.id === id)
  assert.equal(find(entry + 'detail').category, 'factoryCandidate')
  for (const key of ['flags', 'kind']) {
    const item = find(entry + key)
    assert.equal(item.condition, 'entryType === "gc"')
    assert.match(item.role.route, /DEP0152/)
    assert.ok(item.role.route.includes('detail.' + key))
  }
  assert.equal(find(buffer).condition, '--experimental-stream-iter')
  assert.match(find(buffer).role.route, /v24\.24\.0/)
  assert.equal(inspect([buffer], { metadata: {} }).rows[0].role, undefined)
})

// 真实实例取得和启动阶段拒绝各自计数，失败的用例不得留下工厂通过记录。
test('factoryAndRejectionRemainSeparate', () => {
  const factory = 'node:zlib.ZlibBase'
  const registration = 'node:v8.startupSnapshot.addSerializeCallback'
  const sample = {
    id: 'behavior/conditions', apis: [factory, registration], status: 'PASS',
    reference: { status: 'pass' }, target: { status: 'pass' },
    sourceVerificationTypes: { [factory]: 'factory', [registration]: 'error' },
  }
  const run = () => inspect(sample.apis, { tests: [sample] })
  const data = run()
  assert.equal(data.summary.byCategory.factoryResult, 1)
  assert.equal(data.summary.byOutcome.factory, 1)
  assert.equal(data.summary.byOutcome.restricted, 1)
  assert.equal(data.summary.byOutcome.operation, undefined)
  sample.target.status = 'fail'
  assert.equal(run().summary.byCategory.factoryResult, undefined)
  assert.equal(run().summary.byOutcome.linked, 2)
})
