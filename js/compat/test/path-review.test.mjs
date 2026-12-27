import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeAudit } from '../audit.mjs'

function script(id, verificationTypes, options = {}) {
  const apis = Object.keys(verificationTypes)
  return {
    id, apis, verificationTypes, verifiedApis: apis,
    status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' }, ...options,
  }
}

function plan(tests, names, extra = {}) {
  const apis = Object.fromEntries(names.map(id => [id, {
    status: 'PASS', differences: [], module: id.split('.')[0], reference: { kind: 'function' },
  }]))
  return { schemaVersion: 1, metadata: {}, tests, apis, modules: {}, ...extra }
}

async function output(t, input) {
  const directory = await mkdtemp(join(tmpdir(), 'node-public-paths-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeAudit(directory, input)
  const read = suffix => readFile(join(directory, 'api-review.' + suffix), 'utf8')
  return { report: JSON.parse(await read('json')), csv: await read('csv'), markdown: await read('md') }
}

// 人工分支和普通路径采用相同的条件归属，未通过的场景不能提供权限或数据来源说明。
test('pathReviewPreservesAuthorizedModesAndMeasurements', async t => {
  const fork = 'node:child_process.fork'
  const run = 'node:child_process.execFile'
  const usage = 'node:process.cpuUsage'
  const testCases = [
    script('fork-ipc', { [fork]: 'call' }, { mode: 'fork', verifiedBranches: { [fork]: 'fork-ipc' } }),
    script('fork-denied', { [fork]: 'error' }),
    script('command', { [run]: 'call' }, { mode: 'script-command', flags: ['--explicit'] }),
    script('denied', { [run]: 'error' }, { mode: 'memory' }),
    script('count', { [usage]: 'call' }, {
      mode: 'app-process-cpu', measurement: { node: '参考进程时间', android: '宿主进程时间', unit: '微秒' },
    }),
    script('failed', { [fork]: 'call' }, {
      mode: 'app-current-identity', flags: ['--failed'], target: { status: 'fail' },
    }),
  ]
  const { report, csv } = await output(t, { report: plan(testCases, [fork, run, usage]) })
  const notes = id => report.rows.find(row => row.id === id).notes.join(' ')
  assert.match(notes(fork), /正向样本.*仅允许指定脚本建立父子会话 IPC/)
  assert.doesNotMatch(notes(fork), /--failed|原值匹配/)
  assert.match(notes(run), /正向样本.*仅授权指定的本地脚本命令/)
  assert.match(notes(run), /预期错误.*内存卷/)
  assert.equal(notes(run).split('--explicit').length, 2)
  assert.match(notes(usage), /计数归属宿主应用进程.*参考进程时间.*宿主进程时间.*微秒/)
  assert.equal(notes(usage).split('宿主进程时间').length, 2)
  assert.match(csv, /node:child_process.fork.*仅允许指定脚本建立父子会话 IPC/)
})

// 默认状态样本与真实握手观察分开计数。没有历史复核行时也保留经过核实的关联场景差异。
test('pathReviewKeepsObservedLimitationsWithoutChangingOutcomes', async t => {
  const local = 'node:tls.TLSSocket.prototype.getFinished'
  const peer = 'node:tls.TLSSocket.prototype.getPeerFinished'
  const unrelated = 'node:tls.getCiphers'
  const ids = [local, peer, unrelated]
  const names = Object.fromEntries(ids.map(id => [id, 'call']))
  const tests = [
    script('behavior/review-tls-before-handshake', names),
    script('integration/tls-finished-12', {}, {
      apis: [local, peer], status: 'PLATFORM_LIMITED', mode: 'tls-loopback',
      platformReason: '实际握手后 Android 报告 ENOTSUP。',
    }),
    script('other-observed', {}, {
      apis: [unrelated], status: 'PLATFORM_LIMITED', platformReason: '附带场景差异。',
    }),
    script('failed', {}, {
      apis: ids, status: 'PLATFORM_LIMITED', target: { status: 'fail' }, platformReason: '不可采用的说明',
    }),
  ]
  const current = plan(tests, ids, { metadata: { selection: ['node:tls'] } })
  const { report, markdown, csv } = await output(t, { report: current })
  assert.equal(report.summary.direct, 3)
  assert.equal(report.summary.boundary, 0)
  for (const row of report.rows) {
    const notes = row.notes.join(' ')
    assert.doesNotMatch(notes, /不可采用/)
    if (row.id === unrelated) {
      assert.match(notes, /附带场景差异/)
      assert.doesNotMatch(notes, /握手前|ENOTSUP/)
    } else {
      assert.match(notes, /握手前.*销毁后.*ENOTSUP/)
      assert.equal(notes.split('ENOTSUP').length, 2)
    }
  }
  assert.match(markdown, /仅统计所选的 4 个用例/)
  assert.match(markdown, /getPeerFinished.*正向操作.*ENOTSUP/)
  assert.match(csv, /getFinished.*ENOTSUP/)
})

// 全部参考路径各占一行。没有调用的继承成员、静态关联、单端失败不能借用相邻方法的通过结果。
test('pathReviewSeparatesActualReceiversAndOutcomes', async t => {
  const names = ['x.A.prototype.write', 'x.B.prototype.write', 'x.value', 'x.notice', 'x.missing',
    'x.borrowed', 'x.error', 'x.failed', 'x.shape', 'x.linked'].map(name => 'node:' + name)
  const [called, untouched, scalar, warning, missing, borrowed, error, failed, shape, linked] = names
  const tests = [
    script('call', { [called]: 'call' }, { mode: 'memory', flags: ['--explicit'] }),
    script('alias', { [scalar]: 'value', [warning]: 'warning', [borrowed]: 'borrowed' }),
    script('bad', { [error]: 'error', [shape]: 'signature' }),
    script('not verified', { [failed]: 'event' }, { target: { status: 'fail' } }),
    script('just linked', {}, { apis: [linked] }),
  ]
  const current = plan(tests, names, { boundaries: [
    script('probe', { [missing]: 'call' }, { category: 'boundary', status: 'PLATFORM_LIMITED', platformReason: 'Unavailable' }),
  ] })
  current.apis[missing].status = 'MISSING'
  current.apis[scalar].reference = { kind: 'number', constant: 0 }
  current.apis[scalar].target = { kind: 'number', constant: 1 }
  current.apis[scalar].status = 'PLATFORM_LIMITED'
  current.apis[scalar].differences = ['constant']
  const { report, markdown, csv } = await output(t, { report: current })
  assert.equal(new Set(report.rows.map(row => row.id)).size, names.length)
  const byId = new Map(report.rows.map(row => [row.id, row]))
  assert.deepEqual(report.summary, {
    total: 10, direct: 1, value: 1, restricted: 2, boundary: 1, borrowed: 1, pending: 4,
  })
  assert.deepEqual(report.modules['node:x'], report.summary)
  assert.equal(byId.get(untouched).outcome, 'pending')
  assert.equal(byId.get(failed).outcome, 'pending')
  assert.equal(byId.get(called).tests[0].flags[0], '--explicit')
  assert.equal(byId.get(missing).boundaries[0].observed, true)
  assert.equal(byId.get(missing).tests.length, 0)
  assert.equal(byId.get(scalar).constant.reference, 0)
  assert.match(markdown, /node:x\.missing/)
  assert.equal(csv.charCodeAt(0), 0xfeff)
  assert.equal(csv.trimEnd().split('\r\n').length, names.length + 1)
  assert.ok(csv.includes('"0","1"'))
})

// 重新核对使用最近一次完整执行作为起点，不把更早的人工复核基线混入本次增减。
test('pathReviewComparesOnlyTheRequestedRegressionBaseline', async t => {
  const names = ['node:x.new', 'node:x.kept', 'node:x.lost', 'node:x.old']
  const [added, kept, lost, removed] = names
  const baseline = plan([script('before', { [added]: 'value', [kept]: 'getter', [lost]: 'call', [removed]: 'event' })], names)
  const auditBaseline = plan([script('past', { [added]: 'call', [lost]: 'error' })], names)
  const current = plan([script('last', { [added]: 'constructor', [kept]: 'setter', [lost]: 'error' })], names.slice(0, 3))
  const { report } = await output(t, { report: current, baseline, auditBaseline })
  assert.equal(report.summary.gainedDirect, 1)
  assert.equal(report.summary.lostDirect, 1)
  assert.equal(report.summary.retired, 1)
  assert.equal(report.rows.find(row => row.id === added).previous.classification, 'value')
  assert.ok(!report.rows.some(row => row.id === removed))
})

// CSV 保留逗号和引号并转义潜在的公式，报告不会把跨行文字变成新记录。
test('pathReviewEscapesCsvFields', async t => {
  const id = 'node:x[Symbol.for("quoted,entry")]'
  const test = script('=sum(1,2)\nthird', { [id]: 'call' })
  const { csv } = await output(t, { report: plan([test], [id]) })
  assert.match(csv, /""quoted,entry""/)
  assert.ok(csv.includes("'=sum(1,2) third"))
  assert.equal(csv.trimEnd().split('\n').length, 2)
})
