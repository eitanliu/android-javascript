import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Dir, opendir, opendirSync } from 'node:fs'
import { mkdtemp, opendir as openAsync, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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

// 具体错误只归属于已通过的用例和真实接收者，其他测试模式或单端失败不能套用这次结论。
test('auditExplainsVerifiedTerminalAndTlsErrors', () => {
  const input = 'node:tty.ReadStream.prototype.'
  const output = 'node:tty.WriteStream.prototype.'
  const renegotiate = 'node:tls.TLSSocket.prototype.renegotiate'
  const identity = 'node:process.setuid'
  const fields = ['connect', 'resetAndDestroy', 'compose']
  const ids = [input, output].flatMap(prefix => fields.map(key => prefix + key))
  const statuses = Object.fromEntries([...ids, renegotiate, identity, input + 'read'].map(id => [id, 'PASS']))
  const terminal = (mode, name, prefix) => check('behavior/review-tty-' + name,
    Object.fromEntries(fields.map(field => [prefix + field, 'error'])), { mode })
  const samples = [
    terminal('pty', 'input', input), terminal('pty', 'output', output),
    check('behavior/review-tls-settings', { [renegotiate]: 'error' }),
    check('borrow', { [input + 'read']: 'borrowed' }),
    check('current', { [identity]: 'call' }, { mode: 'app-current-identity' }),
  ]
  const audit = auditApis({ report: report(statuses, samples) })
  const reason = id => audit.rows.find(row => row.id === id).condition
  for (const prefix of [input, output]) {
    assert.match(reason(prefix + 'connect'), /伪终端.*ERR_MISSING_ARGS/)
    assert.match(reason(prefix + 'resetAndDestroy'), /伪终端.*ERR_INVALID_HANDLE_TYPE/)
    assert.match(reason(prefix + 'compose'), /伪终端.*EOF/)
  }
  assert.match(reason(input + 'read'), /仅借用/)
  assert.match(reason(renegotiate), /ERR_INVALID_ARG_TYPE.*未发起/)
  assert.doesNotMatch(reason(renegotiate), /未交付第二次握手/)
  assert.match(audit.scoped.find(row => row.id === identity).condition, /原值匹配时不进入系统设置调用/)
  const other = auditApis({ report: report(statuses, [
    terminal('default', 'input', input), terminal('pty', 'input', output),
    { ...samples[2], target: { status: 'fail' } },
    check('unrelated', { [renegotiate]: 'error' }),
  ]) })
  for (const row of other.rows) assert.doesNotMatch(row.condition, /伪终端|未发起|ERR_INVALID_ARG_TYPE|借用/)
})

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
  assert.equal(result.summary.reviewedBaseline, 4)
  assert.equal(result.summary.scanned, 4)
  assert.equal(result.summary.gainedDirect, 2)
  const find = id => result.rows.find(row => row.id === id)
  assert.equal(find('node:x.old').current.classification, 'absent')
  assert.equal(find('node:x.old').gainedDirect, false)
  assert.equal(find('node:x.noLongerTested').gainedDirect, false)
  assert.equal(find('node:x.fresh').inGapBaseline, false)
  assert.equal(find('node:x.fresh').previouslyReviewed, false)
  assert.equal(find('node:x.fixed').previouslyReviewed, true)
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

// Node.js 24 的公开 opendir 入口传入内部目录句柄。路径作为构造首参可生成对象，但不能据此正常读取和关闭。
test('dirPublicFactoriesSupplyUsableHandles', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dir-public-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'entry'), 'test')
  assert.throws(() => new Dir(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => new Dir(null, directory), { code: 'ERR_MISSING_ARGS' })
  const invalid = new Dir(directory)
  assert.ok(invalid instanceof Dir)
  assert.equal(invalid.path, undefined)
  assert.throws(() => invalid.readSync(), TypeError)
  assert.throws(() => invalid.closeSync(), TypeError)
  const callback = file => new Promise((resolve, reject) => {
    opendir(file, (error, dir) => error ? reject(error) : resolve(dir))
  })
  for (const open of [opendirSync, callback, openAsync]) {
    const dir = await open(directory)
    try {
      assert.ok(dir instanceof Dir)
      assert.equal(dir.path, directory)
      assert.equal(dir.readSync().name, 'entry')
      assert.equal(dir.readSync(), null)
    } finally {
      dir.closeSync()
    }
    assert.throws(() => dir.readSync(), { code: 'ERR_DIR_CLOSED' })
  }
})

// 固定复核与回归、原始缺口三份基线互不替代。省略新选项时沿用原先的回归基线。
test('auditCliSelectsIndependentBaseline', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-versions-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = 'node:x.fn'
  const states = { [id]: 'PASS' }
  const current = report(states, [check('positive', { [id]: 'call' })])
  const recent = report(states, [check('other', { [id]: 'value' })])
  const fixed = report(states, [check('negative', { [id]: 'error' })])
  const gap = report({ [id]: 'MISSING' })
  for (const [name, data] of Object.entries({ current, recent, fixed, gap })) {
    data.schemaVersion = 1
    data.metadata.generatedAt = name
    await writeFile(join(directory, name), JSON.stringify(data))
  }
  const run = async extra => {
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../audit.mjs', import.meta.url)), '--report', 'current', '--baseline', 'recent',
      '--gap-baseline', 'gap', '--out', '.', ...extra,
    ], { cwd: directory, env: {} })
    return JSON.parse(await readFile(join(directory, 'api-audit.json'), 'utf8'))
  }
  const result = await run(['--audit-baseline', 'fixed'])
  assert.equal(result.baseline.generatedAt, 'recent')
  assert.equal(result.gapBaseline.generatedAt, 'gap')
  assert.equal(result.auditBaseline.generatedAt, 'fixed')
  assert.equal(result.summary.gapBaseline, 1)
  assert.equal(result.summary.gainedDirect, 1)
  assert.equal(result.rows[0].previous.classification, 'errorOnly')
  const fallback = await run([])
  assert.equal(fallback.auditBaseline.generatedAt, 'recent')
  assert.equal(fallback.summary.reviewed, 0)
  // 独立记录的边界与旧版内嵌用例都能按 ID 重算，重复选择不重复计入。
  current.boundaries = [check('boundary/new', { [id]: 'error' }, { category: 'boundary' })]
  await writeFile(join(directory, 'current'), JSON.stringify(current))
  const separate = await run(['--boundary', 'boundary/new'])
  assert.equal(separate.rows[0].boundaries.length, 1)
  assert.equal(separate.rows[0].current.classification, 'direct')
})

// 已恢复导出的路径仍需说明实际测试条件。未通过的监听、关联名称和未运行的检查都不能证明授权能力。
test('auditUsesPassedScopeAndObservedDifferences', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-scopes-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const inspector = 'node:inspector.open'
  const peer = 'node:inspector/promises.open'
  const finished = 'node:tls.TLSSocket.prototype.getFinished'
  const coverage = 'node:v8.takeCoverage'
  const stop = 'node:v8.stopCoverage'
  const ids = [inspector, peer, finished, coverage, stop]
  const auditBaseline = report(Object.fromEntries(ids.map(id => [id, 'MISSING'])))
  const tests = [
    check('behavior/inspector-loopback', { [inspector]: 'call' }, { mode: 'inspector-loopback' }),
    check('failed', { [peer]: 'call' }, { mode: 'inspector-loopback', status: 'REFERENCE_FAILED', reference: { status: 'fail' } }),
    check('behavior/parity-tls-finished-state', { [finished]: 'call' }),
    check('tls-handoff', {}, {
      mode: 'tls-loopback', apis: [finished], status: 'PLATFORM_LIMITED',
      platformReason: '握手完成后返回 ENOTSUP。',
    }),
    check('integration/parity-memory-v8-coverage', { [coverage]: 'call' }, {
      mode: 'memory', measurement: { node: 'V8 计数', android: '源码插桩计数' },
    }),
    check('linked', {}, { apis: [stop], mode: 'memory' }),
    check('no-support', { [stop]: 'call' }, {
      category: 'boundary', platformReason: '仅核对公开名称。', status: 'PLATFORM_LIMITED',
    }),
  ]
  const current = report(Object.fromEntries(ids.map(id => [id, 'PASS'])), tests)
  const result = await writeAudit(directory, { report: current, auditBaseline })
  const item = id => result.rows.find(row => row.id === id)
  assert.equal(result.summary.gainedDirect, 3)
  assert.equal(result.summary.observedBoundaries, 1)
  assert.equal(result.summary.scopedSamples, 3)
  assert.match(item(inspector).condition, /回环/)
  assert.doesNotMatch(item(peer).condition, /回环/)
  assert.equal(item(peer).current.classification, 'none')
  assert.match(item(finished).condition, /握手前.*销毁后.*ENOTSUP/)
  assert.equal(item(finished).boundaries[0].scenario, true)
  assert.match(item(coverage).condition, /源码插桩计数/)
  assert.equal(item(stop).current.classification, 'none')
  assert.equal(item(stop).notes.length, 0)
  assert.match(await readFile(join(directory, 'api-audit.md'), 'utf8'), /仅核对公开名称/)
})

// 导出存在、相邻分支成功、借用、拒绝和单端成功都不能证明人工复核的具体操作可用。
test('manualBranchesRequireMatchedPassingOperations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-manual-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const child = 'node:child_process.fork'
  const cluster = 'node:cluster.fork'
  const disconnect = 'node:cluster.Worker.prototype.disconnect'
  const start = 'node:repl.start'
  const server = 'node:repl.REPLServer'
  const states = Object.fromEntries([child, cluster, disconnect, start, server].map(id => [id, 'PASS']))
  states['node:tls.TLSSocket.prototype.getFinished'] = 'MISSING'
  const auditBaseline = report(states, [
    check('shared-global', { [start]: 'call' }),
    check('constructor-identity', { [server]: 'value' }),
  ])
  const attempted = (name, id, type, branch, options = {}) =>
    check(name, { [id]: type }, { verifiedBranches: { [id]: branch }, ...options })
  const current = report(states, [
    attempted('denied', child, 'error', 'fork-ipc'),
    attempted('child', child, 'call', 'fork-ipc', { mode: 'script-command' }),
    attempted('cluster', cluster, 'call', 'fork-ipc', { reference: { status: 'fail' } }),
    attempted('detached', disconnect, 'call', 'disconnected'),
    attempted('borrowed', disconnect, 'borrowed', 'connected-ipc'),
    attempted('other', start, 'call', 'custom-eval'),
    attempted('linked', start, 'value', 'isolated-default-eval'),
    attempted('mismatch', start, 'call', 'isolated-default-eval', { status: 'FAIL' }),
    attempted('crash', server, 'constructor', 'isolated-default-eval', { target: { status: 'crash' } }),
    attempted('isolated', server, 'constructor', 'isolated-default-eval'),
  ])
  const audit = await writeAudit(directory, { report: current, auditBaseline })
  assert.equal(audit.summary.scanned, 6)
  assert.equal(audit.summary.reviewed, 1)
  assert.deepEqual(audit.summary.manual, { tracked: 5, previouslyVerified: 0, verified: 2 })
  const find = id => audit.manual.find(row => row.id === id)
  assert.deepEqual(find(child).current.branchTests, ['child'])
  assert.deepEqual(find(child).current.tests.map(item => item.type), ['error', 'call'])
  assert.equal(find(cluster).current.branchVerified, false)
  assert.equal(find(disconnect).current.branchVerified, false)
  assert.equal(find(start).current.branchVerified, false)
  assert.equal(find(server).current.branchVerified, true)
  assert.deepEqual(find(server).current.unverified, ['crash'])
  const markdown = await readFile(join(directory, 'api-audit.md'), 'utf8')
  assert.match(markdown, /人工复核的指定分支（5）/)
  assert.match(markdown, /复核基线有 0 条具备该分支证据，本次有 2 条/)
  assert.match(markdown, /js\/src\/cluster\.js:48-54/)
  assert.match(markdown, /script-command/)
})
