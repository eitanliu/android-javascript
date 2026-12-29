import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { auditApis, writeAudit } from '../audit.mjs'

const path = 'node:fs.open'
function check(id, type, mode = 'default', extra = {}) {
  return {
    id, mode, category: 'behavior', apis: [path], verifiedApis: [path], verificationTypes: { [path]: type },
    status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' }, ...extra,
  }
}

function input(tests, status = 'PASS', auditBaseline) {
  const report = {
    schemaVersion: 1, tests, metadata: { platform: 'android' }, modules: {},
    apis: { [path]: { module: 'node:fs', status, differences: [], reference: { kind: 'function' } } },
  }
  return { report, auditBaseline }
}

async function reports(t, source) {
  const dir = await mkdtemp(join(tmpdir(), 'error-branches-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const audit = await writeAudit(dir, source)
  const data = JSON.parse(await readFile(join(dir, 'error-branches.json'), 'utf8'))
  return { dir, audit, data }
}

// 同一路径不同模式分组，同模式的多个错误样本保留原 ID，不能扩大路径和审计分母。
test('errorBranchesGroupByModeAndPreserveSamples', async t => {
  const source = input([
    check('bad-argument', 'error'),
    check('not-found', 'error', 'memory'),
    check('conflict', 'error', 'memory'),
    check('real-handle', 'call', 'memory'),
    check('real-file', 'constructor', 'files'),
  ])
  const before = structuredClone(source)
  const { audit, data } = await reports(t, source)
  const { current } = data.summary
  assert.equal(current.paths, 1)
  assert.equal(current.groups, 2)
  assert.equal(current.samples, 3)
  assert.equal(current.verified, 3)
  const normal = data.rows.find(row => row.mode === 'default')
  const memory = data.rows.find(row => row.mode === 'memory')
  assert.equal(normal.classification, 'otherModes')
  assert.deepEqual(normal.otherModes.map(item => item.id), ['real-handle', 'real-file'])
  assert.equal(memory.classification, 'sameMode')
  assert.deepEqual(memory.errors.map(item => item.id), ['not-found', 'conflict'])
  assert.deepEqual(memory.sameMode.map(item => item.id), ['real-handle'])
  assert.deepEqual(source, before)
  assert.deepEqual(audit, auditApis(before))
  assert.equal(data.summary.scanned, audit.summary.scanned)
  assert.equal(data.summary.reviewed, audit.summary.reviewed)
})

// 审计表未展开的普通会话也要列出，不能把静态描述、身份检查或借用当成正向调用。
test('errorBranchesIncludeDirectRowsOmittedFromAuditTable', async t => {
  const source = input([check('error', 'error'), check('ordinary', 'getter')])
  const { audit, data } = await reports(t, source)
  assert.equal(audit.rows.length + audit.scoped.length, 0)
  assert.equal(data.rows[0].classification, 'sameMode')
  const second = await reports(t, input([
    check('error', 'error'), check('borrowed', 'borrowed'), check('identity', 'value'),
    check('static', 'signature'), check('structure', 'call', 'default', { category: 'structure' }),
    check('unlinked', 'event', 'default', { verifiedApis: [] }),
  ]))
  const row = second.data.rows[0]
  assert.equal(row.classification, 'errorWithValue')
  assert.equal(row.sameMode.length + row.otherModes.length, 0)
  assert.deepEqual(row.values.map(test => test.id), ['identity'])
  assert.deepEqual(row.borrowed.map(test => test.id), ['borrowed'])
})

// 汇总、任一执行端失败或暂缺都不能证明成功。已标注的不同分支也不能相互补齐。
test('errorBranchesRequireBothRuntimesAndMatchingBranch', async t => {
  const event = extra => ({ verifiedBranches: { [path]: 'special' }, ...extra })
  const source = input([
    check('observed', 'error', 'files', event()),
    check('failed-reference', 'call', 'files', event({ reference: { status: 'fail' } })),
    check('missing-target', 'call', 'files', event({ target: null })),
    check('failed-target', 'call', 'files', event({ target: { status: 'crash' } })),
    check('mismatch', 'setter', 'files', event({ status: 'FAIL' })),
    check('platform', 'event', 'files', event({ status: 'PLATFORM_LIMITED' })),
    check('different', 'call', 'files', { verifiedBranches: { [path]: 'other' } }),
    check('failed-error', 'error', 'memory', { status: 'TIMEOUT' }),
  ])
  const { data } = await reports(t, source)
  assert.equal(data.summary.current.verified, 1)
  assert.equal(data.summary.current.classifications.unverified, 1)
  const row = data.rows.find(item => item.mode === 'files')
  assert.equal(row.classification, 'errorOnly')
  assert.equal(row.rejected.length, 5)
  assert.equal(row.sameMode.length + row.otherModes.length, 0)
})

// 本轮缺失和不再登记的基线样本应分开保留，不能把删除测试算作已补齐。
test('errorBranchesRetainTheBaselineDenominator', async t => {
  const past = input([check('first', 'error'), check('old-mode', 'error', 'memory')]).report
  const { data } = await reports(t, input([check('missing', 'error')], 'MISSING', past))
  assert.equal(data.summary.previous.groups, 2)
  assert.equal(data.summary.current.groups, 1)
  assert.equal(data.rows[0].classification, 'missing')
  assert.equal(data.summary.baselineOnly, 1)
  assert.equal(data.baselineOnly[0].errors[0].id, 'old-mode')
  assert.equal(data.summary.current.classifications.sameMode, 0)
})

// 平台拒绝的实际 ID 和观察状态单列，未通过的拒绝用例不算作已观察。
test('errorBranchesWriteBoundaryEvidenceSeparately', async t => {
  const source = input([check('sample|<label>', 'error')])
  const legacy = ['node:process.execve', 'node:process.dlopen']
  source.report.boundaries = legacy.map((id, i) => ({
    ...check('boundary/' + id, 'call'), apis: [id], verifiedApis: [id], verificationTypes: { [id]: 'call' },
    category: 'boundary', status: i ? 'FAIL' : 'PASS', platformReason: '系统拒绝',
  }))
  for (const id of legacy) source.report.apis[id] = { module: 'node:process', status: 'PASS', differences: [] }
  const { dir, data } = await reports(t, source)
  assert.equal(data.summary.current.paths, 1)
  assert.equal(data.summary.platformRejections, 2)
  assert.equal(data.summary.observedRejections, 1)
  assert.equal(data.summary.current.classifications.sameMode, 0)
  const text = await readFile(join(dir, 'error-branches.md'), 'utf8')
  assert.match(text, /boundary\/node:process.execve/)
  assert.match(text, /sample&#124;&lt;label&gt;/)
  assert.match(text, /未核实/)
})

// 只写端的拒绝和警告不提供正常调用证据。两条继承路径分别展示原因。
test('errorBranchesExplainWriteOnlyMethods', async t => {
  const ids = ['ClientRequest', 'ServerResponse'].map(name => 'node:http.' + name + '.prototype.pipe')
  const sample = {
    ...check('blocked', 'error'), apis: ids, verifiedApis: ids,
    verificationTypes: Object.fromEntries(ids.map(id => [id, 'error'])),
  }
  const source = input([sample])
  source.report.apis = Object.fromEntries(ids.map(id => [id, { module: 'node:http', status: 'PASS' }]))
  const { data, dir } = await reports(t, source)
  assert.equal(data.summary.current.classifications.errorOnly, 2)
  assert.ok(data.rows.every(row => row.condition.includes('只写')))
  const text = await readFile(join(dir, 'error-branches.md'), 'utf8')
  assert.match(text, /没有正向调用证据的错误分支/)
  for (const id of ids) assert.ok(text.includes(id))
})

// 真实对象身份和拒绝直接构造可同时成立。警告单列，三份报告使用同一项说明。
test('reportsShareConstructorAndWarningReasons', async t => {
  const constructors = [
    'Navigator', 'Crypto', 'SubtleCrypto', 'AbortSignal', 'MessagePort', 'Performance', 'PerformanceEntry',
    'PerformanceMeasure', 'PerformanceResourceTiming', 'PerformanceObserverEntryList', 'ReadableByteStreamController',
    'ReadableStreamBYOBRequest', 'ReadableStreamDefaultController', 'TransformStreamDefaultController', 'WritableStreamDefaultController',
  ].map(name => 'global.' + name)
  const fail = 'node:assert/strict.strict.fail'
  const warning = 'node:http2.Http2ServerResponse.prototype.statusMessage'
  const sample = (id, apis, type) => ({
    ...check(id, type), apis, verifiedApis: apis,
    verificationTypes: Object.fromEntries(apis.map(path => [path, type])),
  })
  const source = input([
    sample('instances', constructors, 'value'),
    sample('rejected', [...constructors, fail], 'error'),
    sample('behavior/http-review-frame-information', [warning], 'warning'),
  ])
  source.report.apis = Object.fromEntries([...constructors, fail, warning].map(id =>
    [id, { module: id.split('.')[0], status: 'PASS' }]))
  const { data, dir, audit } = await reports(t, source)
  const paths = JSON.parse(await readFile(join(dir, 'api-review.json'), 'utf8'))
  const md = await readFile(join(dir, 'error-branches.md'), 'utf8')
  assert.equal(paths.summary.direct, 0)
  assert.equal(paths.summary.restricted, 17)
  assert.equal(data.summary.current.samples, 16)
  assert.equal(data.summary.current.classifications.errorWithValue, 15)
  assert.equal(data.warnings.length, 1)
  assert.match(data.warnings[0].condition, /空串.*写入被忽略.*一次 UnsupportedWarning/)
  assert.match(md, /fail 的预期行为就是抛出/)
  assert.match(md, /警告不计入/)
  for (const item of [...data.rows, ...data.warnings]) {
    const record = paths.rows.find(row => row.id === item.id)
    assert.ok(record.notes.includes(item.condition))
    assert.equal(audit.rows.find(row => row.id === item.id).condition, item.condition)
    assert.doesNotMatch(item.condition, /按本次用例/)
    if (constructors.includes(item.id)) assert.match(item.condition, /不允许直接构造.*实例来源/)
  }
})

// 只有探针记录明确表明原生可用、Android 端不可用，才把参数测试或方法调用归到原生端。
test('boundaryNotesUseObservedAvailability', async t => {
  const id = 'node:worker_threads.Worker.prototype.cpuUsage'
  const source = input([])
  source.report.apis = { [id]: { module: 'node:worker_threads', status: 'MISSING' } }
  const observed = {
    ...check('boundary/worker-cpu', 'call'), category: 'boundary', apis: [id], status: 'PLATFORM_LIMITED',
    reference: { status: 'pass', value: '{"available":true}' }, target: { status: 'pass', value: '{"available":false}' },
    platformReason: '仅验证已退出 Worker 的拒绝路径。',
  }
  source.report.boundaries = [
    observed,
    { ...observed, id: 'boundary/unverified', target: { status: 'fail', value: '{"available":false}' }, platformReason: '未核实描述' },
  ]
  const { audit } = await reports(t, source)
  assert.match(audit.rows[0].condition, /Android 端未导出.*Node.js 端仅验证已退出 Worker/)
  assert.doesNotMatch(audit.rows[0].condition, /未核实描述/)
  source.report.boundaries = [{ ...observed, target: { status: 'pass', value: 'other' } }]
  assert.doesNotMatch(auditApis(source).rows[0].condition, /Android 端未导出/)
})

// 离线重算与运行器复用同一次审计。保留三份独立基线、实际启动参数和原有模式统计。
test('errorBranchCliReproducesAllReportsWithFlags', async t => {
  const flags = ['--experimental-network-inspection', '--experimental-storage-inspection']
  const verifiedBranches = { [path]: 'open-existing' }
  const source = {
    report: input([check('bad', 'error', 'default', { verifiedBranches }),
      check('events', 'event', 'default', { flags, verifiedBranches })]).report,
    baseline: input([check('recent', 'call')]).report,
    auditBaseline: input([check('old', 'error')]).report,
    gapBaseline: input([], 'MISSING').report,
  }
  for (const [name, value] of Object.entries(source)) value.metadata.generatedAt = name
  const { dir, audit, data } = await reports(t, source)
  assert.equal(data.baseline.generatedAt, 'baseline')
  assert.equal(data.auditBaseline.generatedAt, 'auditBaseline')
  assert.equal(data.gapBaseline.generatedAt, 'gapBaseline')
  assert.equal(data.summary.gapBaseline, 1)
  assert.equal(data.summary.current.classifications.sameMode, 1)
  assert.equal(data.summary.current.flaggedOnly, 1)
  assert.equal(data.summary.previous.flaggedOnly, 0)
  assert.deepEqual(data.rows[0].sameMode[0].flags, flags)
  assert.equal(data.previous[0].errors[0].flags, undefined)
  assert.deepEqual(audit.rows[0].current.directModes, ['default'])
  for (const [name, value] of Object.entries(source)) await writeFile(join(dir, name), JSON.stringify(value))
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../audit.mjs', import.meta.url)), '--report', 'report', '--baseline', 'baseline',
    '--gap-baseline', 'gapBaseline', '--audit-baseline', 'auditBaseline', '--out', 'offline',
  ], { cwd: dir, env: {} })
  for (const file of ['api-audit.json', 'api-audit.md', 'error-branches.json', 'error-branches.md']) {
    const content = await readFile(join(dir, file), 'utf8')
    assert.equal(await readFile(join(dir, 'offline', file), 'utf8'), content)
    for (const flag of flags) assert.ok(content.includes(flag))
    assert.ok(content.includes(verifiedBranches[path]))
  }
  source.report.tests.push(check('normal', 'call', 'default', { verifiedBranches }))
  const mixed = await reports(t, source)
  assert.equal(mixed.data.summary.current.flaggedOnly, 0)
})
