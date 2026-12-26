import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { auditApis, writeAudit } from '../audit.mjs'

const api = (id, status = 'PASS') => ({
  module: id.split('.')[0], status, differences: [], reference: { kind: 'function' },
  target: status === 'MISSING' ? null : { kind: 'function' },
})
function report(statuses, tests = []) {
  return {
    metadata: { platform: 'android' }, tests, modules: {},
    apis: Object.fromEntries(Object.entries(statuses).map(([id, status]) => [id, api(id, status)])),
  }
}
function check(id, verificationTypes, extra = {}) {
  const apis = Object.keys(verificationTypes)
  return {
    id, apis, verifiedApis: apis, verificationTypes, status: 'PASS',
    reference: { status: 'pass' }, target: { status: 'pass' }, ...extra,
  }
}

// 结构存在不证明行为。仅关联、静态结构和原生或目标失败均不能使错误路径升级为正向操作。
test('auditCountsOnlyVerifiedOperations', () => {
  const statuses = {
    'node:x.fn': 'PASS', 'node:x.other': 'PASS', 'node:x.a': 'PASS', 'node:x.b': 'PASS',
    'node:x.c': 'PASS', 'node:x.d': 'PASS', 'node:x.e': 'PASS', 'node:x.f': 'PASS',
  }
  const data = report(statuses, [
    check('failures', { 'node:x.fn': 'error', 'node:x.a': 'error', 'node:x.c': 'error', 'node:x.d': 'error' }),
    check('borrowed', { 'node:x.b': 'borrowed', 'node:x.d': 'borrowed', 'node:x.e': 'borrowed' }),
    check('read', { 'node:x.a': 'value', 'node:x.e': 'value', 'node:x.f': 'value' }),
    check('normal', { 'node:x.c': 'constructor' }, { mode: 'memory' }),
    check('signature', { 'node:x.fn': 'signature', 'node:x.other': 'descriptor' }),
    check('only-linked', {}, { apis: ['node:x.fn', 'node:x.other'] }),
    check('native-failure', { 'node:x.fn': 'call' }, { reference: { status: 'fail' } }),
    check('target-crash', { 'node:x.fn': 'call' }, { target: { status: 'crash' } }),
    check('different', { 'node:x.fn': 'call' }, { status: 'FAIL' }),
  ])
  const result = auditApis({ report: data })
  assert.equal(result.summary.scanned, 8)
  assert.deepEqual(result.summary.evidence, {
    errorOnly: 1, none: 1, errorWithValue: 1, borrowedOnly: 1,
    direct: 1, errorAndBorrowed: 1, borrowedWithValue: 1, value: 1,
  })
  assert.equal(result.inventory['node:x.other'].status, 'PASS')
  assert.equal(result.inventory['node:x.other'].classification, 'none')
  const row = result.rows.find(item => item.id === 'node:x.fn')
  assert.deepEqual(row.current.unverified, ['native-failure', 'target-crash', 'different'])
  assert.equal(result.summary.reviewed, 5)
  assert.equal(result.summary.gainedDirect, 0)
})

// 基线窗口取并集。即使样本被删除或原生 API 退出清单，也不能把它算作已验证的改进。
test('auditKeepsHistoryAndOriginalScopeSeparate', () => {
  const gapBaseline = report({ 'node:x.fn': 'PARTIAL', 'node:x.old': 'MISSING', 'node:x.fixed': 'PASS' })
  const baseline = report(
    { 'node:x.fn': 'PASS', 'node:x.old': 'MISSING', 'node:x.fixed': 'PASS', 'node:x.noLongerTested': 'PASS' },
    [check('old', { 'node:x.fn': 'error', 'node:x.fixed': 'borrowed', 'node:x.noLongerTested': 'error' })],
  )
  const current = report(
    { 'node:x.fn': 'PASS', 'node:x.fixed': 'PASS', 'node:x.noLongerTested': 'PASS', 'node:x.fresh': 'MISSING' },
    [check('now', { 'node:x.fn': 'call', 'node:x.fixed': 'getter' }, { mode: 'files' })],
  )
  const result = auditApis({ report: current, baseline, gapBaseline })
  assert.equal(result.summary.gapBaseline, 2)
  assert.equal(result.summary.reviewed, 5)
  assert.equal(result.summary.scanned, 4)
  assert.equal(result.summary.gainedDirect, 2)
  const find = id => result.rows.find(row => row.id === id)
  assert.equal(find('node:x.old').current.classification, 'absent')
  assert.equal(find('node:x.old').gainedDirect, false)
  assert.equal(find('node:x.noLongerTested').gainedDirect, false)
  assert.equal(find('node:x.fresh').inGapBaseline, false)
  assert.equal(find('node:x.fixed').inGapBaseline, false)
  assert.deepEqual(find('node:x.fn').current.directModes, ['files'])
})

// 平台边界对照不提升功能状态。参考进程异常、目标异常和缺少结果分别保持未核实。
test('auditKeepsBoundaryCasesOutOfPositiveSamples', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-results-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = 'node:v8.promiseHooks'
  const targets = {
    [id]: 'MISSING', 'node:crypto.setEngine': 'PASS', 'node:process.execve': 'PASS',
    'node:process.dlopen': 'PASS', 'node:process.release.lts': 'MISSING',
  }
  const boundaries = [
    check('boundary-one', { [id]: 'call' }, { status: 'PLATFORM_LIMITED' }),
    check('boundary-two', { 'node:crypto.setEngine': 'call' }),
    check('boundary-three', { 'node:process.execve': 'call' }, { reference: { status: 'fail' } }),
    check('boundary-four', { 'node:process.dlopen': 'call' }, { target: { status: 'error' } }),
    check('boundary-five', { 'node:process.release.lts': 'call' }, { target: null }),
  ]
  const data = report(targets, [
    ...boundaries, check('conditional', { 'node:process.release.lts': 'value' }, { mode: 'node-release-metadata' }),
  ])
  const result = await writeAudit(directory, { report: data, boundaries })
  assert.equal(result.summary.legacy, 3)
  assert.equal(result.summary.observedBoundaries, 2)
  assert.equal(result.summary.shape.MISSING, 2)
  assert.equal(result.summary.evidence.none, 4)
  assert.equal(result.summary.evidence.value, 1)
  assert.equal(result.inventory[id].status, 'MISSING')
  assert.equal(result.inventory[id].classification, 'none')
  assert.equal(result.rows.find(row => row.id === id).boundaries[0].observed, true)
  const saved = JSON.parse(await readFile(join(directory, 'api-audit.json'), 'utf8'))
  assert.deepEqual(saved.summary, result.summary)
  const md = await readFile(join(directory, 'api-audit.md'), 'utf8')
  assert.match(md, /边界未核实/)
  assert.match(md, /useNodeReleaseMetadata/)
  assert.match(md, /Promise/)
})
