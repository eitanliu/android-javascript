import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { compareReflection } from '../reflect.mjs'
import { writeInterruptedRun, writeReport } from '../report.mjs'

const info = { available: true, kind: 'object', cjs: true, esm: true }
const method = { module: 'node:path', kind: 'function', arity: 1 }
const reference = {
  version: 'v24.24.0',
  modules: { 'node:path': info, 'node:events': info },
  apis: { 'node:path.basename': method, 'node:path.join': method, 'node:events.once': { ...method, module: 'node:events' } },
}
const target = {
  platform: 'android',
  modules: { 'node:path': info, 'node:events': { available: false } },
  apis: { 'node:path.basename': method, 'node:path.join': { ...method, arity: 2 } },
}
const result = (id, status = 'pass', values = {}) => ({
  id, status, stdout: 'ok', stderr: '', exitCode: 0, durationMs: 10, ...values,
})
const entry = id => ({
  id, category: 'official', modules: ['node:path', 'node:path'], apis: ['node:path.basename'],
})

async function run(t, tests = [], extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'compat-report-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const expected = extra.reference ?? reference
  const actual = extra.target ?? target
  const report = await writeReport(directory, {
    reference: expected, target: actual, comparison: compareReflection(expected, actual), tests,
    referenceResults: tests.map(({ id }) => result(id)), targetResults: tests.map(({ id }) => result(id)), ...extra,
  })
  const read = name => readFile(join(directory, name), 'utf8')
  return { report, read, parse: async name => JSON.parse(await read(name)) }
}

// 中断时保留完整前缀及未完成项，独立文件不能混进正常报告，且只存用例编号与结果。
test('interruptedRunRetainsTheConfirmedPrefix', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'compat-interruption-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const tests = ['done', 'running', 'waiting'].map(id => ({ ...entry(id), source: 'not archived' }))
  const failure = Object.assign(Error('Connection lost'), {
    metadata: { sdk: 35 }, results: [result('done')], activeId: 'running', unconfirmedIds: ['waiting'],
  })
  const file = await writeInterruptedRun(directory, tests, failure)
  const content = await readFile(file, 'utf8')
  const data = JSON.parse(content)
  assert.equal(data.planned, 3)
  assert.deepEqual(data.results, failure.results)
  assert.equal(data.activeId, 'running')
  assert.deepEqual(data.unconfirmedIds, ['waiting'])
  assert.equal(data.error.message, failure.message)
  assert.doesNotMatch(content, /not archived/)
  await assert.rejects(readFile(join(directory, 'compatibility.json')), { code: 'ENOENT' })
  failure.unconfirmedIds = ['done']
  await assert.rejects(writeInterruptedRun(directory, tests, failure), /do not match/)
})

// 边界探测独立保留两端观测值，名称存在或预期拒绝不能抬高行为通过率。
test('boundaryResultsStayOutsideBehaviorCounts', async t => {
  const tests = [entry('ordinary')]
  const boundaries = [
    { ...entry('present'), category: 'boundary', platformReason: '引擎没有公开该入口' },
    { ...entry('rejected'), category: 'boundary' },
  ]
  const { parse, read, report } = await run(t, tests, {
    boundaries,
    referenceBoundaries: [result('present', 'pass', { value: 'true' }), result('rejected')],
    targetBoundaries: [result('present', 'pass', { value: 'false' }), result('rejected')],
  })
  assert.equal(report.summary.behavior.planned, 1)
  assert.equal(report.summary.behavior.passed, 1)
  assert.equal(report.apis['node:path.basename'].behavior.planned, 1)
  assert.equal(report.summary.boundaries.planned, 2)
  assert.equal(report.summary.boundaries.platformLimited, 1)
  assert.equal(report.summary.boundaries.passed, 1)
  assert.deepEqual((await parse('api-boundaries.json')).tests.map(row => row.status), ['PLATFORM_LIMITED', 'PASS'])
  assert.equal((await read('junit.xml')).match(/<testcase /g).length, 1)
  assert.match(await read('dashboard.html'), /边界观察/)
  assert.match(await read('dashboard.html'), /href="api-boundaries.json"/)
})

// 存在、形态一致、执行和全量通过各自计数。重复模块关联只计一次，原生未成功不算目标通过。
test('reportSeparatesDenominators', async t => {
  const statuses = ['pass', 'fail', 'skip', 'error', 'timeout', 'crash', 'partial', 'not-a-state', 'unsupported']
  const tests = [...statuses, 'absent', 'invalid-reference', 'limited'].map(entry)
  tests.at(-1).category = 'platform'
  tests.at(-1).platformReason = '操作系统返回值不同'
  const { report, parse, read } = await run(t, tests, {
    targetResults: [
      ...statuses.map(status => result(status, status)), result('invalid-reference'), result('limited', 'pass', { value: 'android' }),
    ].reverse(),
    referenceResults: tests.map(({ id }) => id === 'limited' ? result(id, 'pass', { value: 'linux' }) :
      result(id, id === 'invalid-reference' ? 'fail' : 'pass')),
  })
  const { apis, behavior, categories } = report.summary
  assert.equal(apis.presenceRate, 66.67)
  assert.equal(apis.shapeRate, 33.33)
  assert.equal(report.apis['node:path.join'].behavior.planned, 0)
  assert.equal(report.modules['node:path'].behavior.planned, tests.length)
  assert.equal(report.modules['node:events'].status, 'MISSING')
  assert.equal(behavior.planned, 12)
  assert.equal(behavior.executed, 7)
  for (const field of [
    'passed', 'failed', 'skipped', 'errors', 'timeout', 'crash', 'partial', 'unknown', 'untested',
    'unsupported', 'referenceFailed', 'platformLimited',
  ]) assert.equal(behavior[field], 1, field)
  assert.equal(behavior.passRate, 14.29)
  assert.equal(behavior.coverageRate, 8.33)
  assert.equal(categories.official.planned, 11)
  assert.equal(categories.platform.platformLimited, 1)
  assert.deepEqual((await parse('missing-api.json')).apis, ['node:events.once'])
  assert.deepEqual((await parse('missing-api.json')).modules, ['node:events'])
  assert.equal((await parse('behavior-diff.json')).tests.length, 11)
  assert.equal((await parse('compatibility.json')).summary.behavior.unknown, 1)
  assert.match(await read('junit.xml'), /tests="12" failures="2" errors="5" skipped="4"/)
})

// 平台说明只适用于两个成功结果的预期值差异，不能把崩溃、非零退出、抛错或额外日志归为平台限制。
test('reportRestrictsPlatformDifferencesToValues', async t => {
  const expected = { returnType: 'string', value: 'darwin' }
  const observed = { returnType: 'string', value: 'android' }
  const targetResults = [
    result('same', 'pass', expected),
    result('platform', 'pass', observed),
    result('missing-value', 'pass', { returnType: 'string' }),
    result('log', 'pass', { ...observed, stdout: 'unexpected' }),
    result('stderr', 'pass', { ...observed, stderr: 'warning' }),
    result('type', 'pass', { ...observed, returnType: 'number' }),
    result('exit', 'pass', { ...observed, exitCode: 1 }),
    result('error', 'pass', { ...observed, error: { name: 'Error', code: 'EAGAIN' } }),
    result('thrown', 'fail', { error: { name: 'Error', message: 'boom' } }),
    result('signal', 'crash'),
    result('skip', 'skip'),
  ]
  const tests = targetResults.map(({ id }) => ({ id, category: 'platform', platformReason: '操作系统标识' }))
  const { report } = await run(t, tests, {
    referenceResults: tests.map(({ id }) => result(id, 'pass', expected)), targetResults,
  })
  assert.deepEqual(report.tests.map(test => test.status), [
    'PASS', 'PLATFORM_LIMITED', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'CRASH', 'SKIP',
  ])
  assert.equal(report.summary.behavior.platformLimited, 1)
  assert.equal(report.summary.behavior.failed, 7)
})

// 默认逐字比较。只有显式声明的工作目录和换行差异可以忽略，不同退出值、回调次数和异常码仍然失败。
test('reportNormalizesOnlyDeclaredFields', async t => {
  const tests = ['raw', 'portable', 'near-path', 'typed'].map(id => ({
    ...entry(id), normalize: id === 'raw' ? [] : ['cwd', 'eol'],
  }))
  const { report } = await run(t, tests, {
    referenceResults: tests.map(({ id }) => result(id, 'pass', {
      cwd: '/folder.[1]', stdout: '/folder.[1]/abc\r\n', assertions: 1, error: { name: 'TypeError', code: 'A' },
    })),
    targetResults: tests.map(({ id }) => result(id, 'pass', {
      cwd: '/elsewhere', stdout: id === 'near-path' ? '/elsewhere2/abc\n' : '/elsewhere/abc\n', durationMs: 80,
      error: { name: 'TypeError', code: id === 'typed' ? 'B' : 'A' },
      ...(id === 'typed' ? { assertions: 2, stderr: 'warning', exitCode: 1 } : {}),
    })),
  })
  assert.deepEqual(report.tests.map(row => row.status), ['FAIL', 'PASS', 'FAIL', 'FAIL'])
  assert.equal(report.tests[1].reference.stdout, '/folder.[1]/abc\r\n')
  assert.deepEqual(report.tests[3].differences, ['stderr', 'exitCode', 'assertions', 'error.code'])
  await assert.rejects(run(t, [{ id: 'a', normalize: ['everything'] }]), /未知的规范化规则/)
  await assert.rejects(run(t, [entry('a'), entry('a')]), /重复/)
})

// 输出与返回值分别比较。即使转成文本后的结果相同，数值、字符串和缺少的返回类型也必须区分。
test('reportSeparatesReturnValueAndTypeFromStdout', async t => {
  const tests = ['type', 'value', 'output', 'missing', 'match'].map(entry)
  const expected = { stdout: '1', value: '2', returnType: 'string' }
  const { report } = await run(t, tests, {
    referenceResults: tests.map(({ id }) => result(id, 'pass', expected)),
    targetResults: [
      result('type', 'pass', { ...expected, returnType: 'number' }),
      result('value', 'pass', { ...expected, value: '1' }),
      result('output', 'pass', { ...expected, stdout: '12', value: '' }),
      result('missing', 'pass', { stdout: '1' }),
      result('match', 'pass', expected),
    ],
  })
  assert.deepEqual(report.tests.map(row => row.differences), [
    ['returnType'], ['value'], ['stdout', 'value'], ['value', 'returnType'], [],
  ])
  assert.equal(report.summary.behavior.passed, 1)
  assert.equal(report.summary.behavior.failed, 4)
})

// 仅上游声明发生变化时列入文档和签名变更，不能增加运行时缺项和回归数。
test('reportSeparatesSourceChanges', async t => {
  const { parse } = await run(t, [], {
    sourceApis: { 'node:path.parse': { stability: 2, signatures: ['(path: string)'] }, 'node:path.old': {} },
  })
  const { report } = await run(t, [], {
    baseline: await parse('compatibility.json'),
    sourceApis: { 'node:path.parse': { stability: 0, signatures: ['(path: URL)'] }, 'node:path.new': {} },
  })
  assert.deepEqual(report.changes.sources, {
    added: ['node:path.new'], removed: ['node:path.old'], changed: ['node:path.parse'], deprecated: ['node:path.parse'],
  })
  assert.equal(report.regressions.length, 0)
  assert.equal(report.summary.apis.total, 3)
})

// 旧版测试移除、目标缺项与形态退步需要报告。上游新增和删除的基准 API 分开记录。
test('reportTracksRegressions', async t => {
  const old = await run(t, [entry('lost'), entry('changed')], { target: reference })
  const baseline = await old.parse('compatibility.json')
  const next = {
    ...reference,
    apis: { ...reference.apis, 'node:path.parse': method, 'node:path.basename': { ...method, arity: 2 } },
  }
  delete next.apis['node:path.join']
  const { report, parse } = await run(t, [entry('changed'), entry('new')], {
    baseline, reference: next, targetResults: [result('changed', 'skip'), result('new')],
  })
  assert.deepEqual(report.changes.apis.added, ['node:path.parse'])
  assert.deepEqual(report.changes.apis.removed, ['node:path.join'])
  assert.deepEqual(report.changes.apis.changed, ['node:path.basename'])
  assert.deepEqual(report.changes.tests.changed, ['changed'])
  assert.deepEqual(report.changes.tests.added, ['new'])
  assert.deepEqual(report.changes.tests.removed, ['lost'])
  assert.deepEqual(report.regressions.map(row => [row.id, row.to]), [
    ['lost', 'REMOVED'], ['changed', 'SKIP'], ['node:events', 'MISSING'],
    ['node:path.basename', 'PARTIAL'], ['node:events.once', 'MISSING'],
  ])
  assert.equal((await parse('regression.json')).regressions.length, report.summary.regressions)
  const repeated = await run(t, [entry('lost'), entry('changed')], { baseline, target: reference })
  assert.deepEqual(repeated.report.regressions, [])
  assert.deepEqual(repeated.report.changes.apis.targetChanged, [])
  await assert.rejects(run(t, [], { baseline: {} }), /compatibility.json/)
})

// 测试输出可能包含控制字符、HTML 或闭合脚本。JSON 保留原值，JUnit 和页面内容均需安全转义。
test('reportEscapesEmbeddedValues', async t => {
  const id = 'x<>&"\''
  const message = '</script><script>throw Error("oops")</script>\x01\ud800'
  const { read, parse } = await run(t, [entry(id)], {
    targetResults: [result(id, 'fail', { error: { name: 'Error', message } })],
  })
  const xml = await read('junit.xml')
  assert.match(xml, /x&lt;&gt;&amp;&quot;&apos;/)
  assert.doesNotMatch(xml, /<script>|\x01|\ud800/)
  assert.equal((await parse('compatibility.json')).tests[0].target.error.message, message)
  const page = await read('dashboard.html')
  assert.equal(page.match(/<\/script>/g).length, 2)
  const data = page.match(/<script id="results" type="application\/json">(.+?)<\/script>/s)[1]
  assert.equal(JSON.parse(data).tests[0].reason, message)
  assert.doesNotThrow(() => new Script(page.match(/<script>(.+?)<\/script>/s)[1]))
})

// 没有计划或实际执行时通过率不应显示为百分之百。
test('reportUsesNullForEmptyRates', async t => {
  const empty = { modules: {}, apis: {} }
  const { report, read } = await run(t, [], { reference: empty, target: empty })
  assert.equal(report.summary.behavior.passRate, null)
  assert.equal(report.summary.behavior.coverageRate, null)
  assert.equal(report.summary.apis.presenceRate, null)
  assert.equal(report.summary.apis.shapeRate, null)
  assert.match(await read('junit.xml'), /tests="0"/)
})

// 旧 ID 分母固定，参考端删除、新增缺口和目标退步各自保留，不互相抵消。
test('reportTracksGapTransitionsAcrossVersions', async t => {
  const old = await run(t, [], {
    reference: {
      ...reference,
      apis: { ...reference.apis, 'node:path.retired': method, 'node:path.newSignature': method },
    },
    target: { ...target, apis: { ...target.apis, 'node:path.newSignature': { ...method, arity: 2 } } },
  })
  const baseline = await old.parse('compatibility.json')
  const current = {
    ...reference, version: 'v25.0.0',
    apis: { ...reference.apis, 'node:path.newSignature': { ...method, arity: 2 }, 'node:path.fresh': method },
  }
  const { parse, read, report } = await run(t, [], {
    baseline, reference: current,
    target: {
      ...reference,
      apis: {
        'node:path.join': method,
        'node:path.newSignature': { ...method, arity: 2 },
        'node:events.once': { ...method, module: 'node:events', arity: 4 },
      },
    },
  })
  const gaps = await parse('api-gaps.json')
  assert.equal(gaps.baseline.referenceVersion, 'v24.24.0')
  assert.equal(gaps.metadata.referenceVersion, 'v25.0.0')
  assert.equal(gaps.rows.length, 4)
  assert.equal(new Set(gaps.rows.map(row => row.id)).size, 4)
  assert.deepEqual(gaps.summary.transitions, {
    MISSING: { total: 2, to: { PARTIAL: 1, REMOVED: 1 } },
    PARTIAL: { total: 2, to: { PASS: 2 } },
  })
  assert.equal(gaps.summary.remaining, 1)
  assert.equal(gaps.summary.current, 3)
  assert.deepEqual(gaps.newGaps.map(row => [row.id, row.from, row.to]), [
    ['node:path.basename', 'PASS', 'MISSING'], ['node:path.fresh', 'NEW', 'MISSING'],
  ])
  const find = id => gaps.rows.find(row => row.id === id)
  assert.deepEqual(find('node:path.join').before.differences, [{ field: 'arity', reference: 1, target: 2 }])
  assert.equal(find('node:path.join').targetChanged, true)
  assert.equal(find('node:path.newSignature').referenceChanged, true)
  assert.equal(find('node:path.newSignature').targetChanged, false)
  assert.match(find('node:path.newSignature').reason, /参考结构已变化/)
  assert.deepEqual(find('node:events.once').after.differences, [{ field: 'arity', reference: 1, target: 4 }])
  assert.equal(find('node:path.retired').to, 'REMOVED')
  assert.deepEqual(report.regressions.map(item => item.id), ['node:path.basename'])
  const md = await read('api-gaps.md')
  for (const row of [...gaps.rows, ...gaps.newGaps]) assert.ok(md.includes(row.id))
  assert.match(md, /函数 length 1 → 4/)
  assert.match(md, /退出原生清单/)
  const page = await read('dashboard.html')
  assert.match(page, /href="api-gaps.md"/)
  assert.match(page, /href="api-gaps.json"/)
  const data = JSON.parse(page.match(/<script id="results" type="application\/json">(.+?)<\/script>/s)[1])
  assert.equal(data.gaps.length, 6)
  assert.deepEqual(data.gapSummary, gaps.summary)
})

// 错误分支和借用调用单列，同时验证多种接收者时只计一次。
test('reportDistinguishesBorrowedAndErrorOnlySamples', async t => {
  const id = 'node:path.join'
  const old = await run(t)
  const baseline = await old.parse('compatibility.json')
  for (const [kind, types] of [
    ['direct', ['borrowed', 'call']],
    ['direct', ['warning', 'call']],
    ['warningOnly', ['warning', 'descriptor']],
    ['errorOnly', ['error', 'signature']],
    ['borrowedOnly', ['borrowed', 'prototype']],
    ['errorAndBorrowed', ['borrowed', 'error']],
  ]) {
    const tests = types.map(type => ({
      id: type, apis: [id], verifiedApis: [id], verificationTypes: { [id]: type }, mode: 'memory',
    }))
    const { parse, read } = await run(t, tests, { baseline })
    const { summary } = await parse('api-gaps.json')
    assert.equal(summary.withBehaviorSamples, 1)
    assert.equal(summary.behaviorBreakdown[kind], 1)
    assert.equal(summary.behaviorBreakdown.none, 1)
    assert.equal(Object.values(summary.behaviorBreakdown).reduce((a, b) => a + b), summary.tracked)
    if (types.includes('borrowed')) assert.match(await read('api-gaps.md'), /借用其他接收者调用已核验 · borrowed · PASS · memory/)
  }
})

// 静态引用、原型或签名核验和行为样本独立统计，跳过、基准失败和返回值不一致都不能证明双端通过。
test('reportRequiresExplicitPassingEvidence', async t => {
  const id = 'node:path.join'
  const linked = { id: 'static', apis: [id] }
  const check = (name, type) => ({
    id: name, apis: [id], verifiedApis: [id, id], verificationTypes: { [id]: type },
  })
  const old = await run(t, [linked])
  const tests = [
    linked, check('signature', 'signature'), check('prototype', 'prototype'), check('getter', 'getter'),
    check('skip', 'call'), check('reference-failure', 'call'), check('mismatch', 'call'),
    { ...check('error', 'error'), apis: [], mode: 'memory' },
  ]
  const { parse, read, report } = await run(t, tests, {
    baseline: await old.parse('compatibility.json'),
    referenceResults: tests.map(row => result(row.id, row.id === 'reference-failure' ? 'fail' : 'pass')),
    targetResults: tests.map(row => result(row.id, row.id === 'skip' ? 'skip' : 'pass',
      row.id === 'mismatch' ? { value: 'different' } : {})),
  })
  const gaps = await parse('api-gaps.json')
  const row = gaps.rows.find(row => row.id === id)
  assert.equal(row.before.evidence.behavior, 0)
  assert.equal(row.before.evidence.linked, 1)
  assert.equal(row.after.evidence.linked, 7)
  assert.equal(row.after.evidence.behavior, 2)
  assert.equal(row.after.evidence.structure, 2)
  assert.deepEqual(row.after.evidence.cases.filter(item => item.verified).map(item => item.id),
    ['signature', 'prototype', 'getter', 'error'])
  assert.equal(row.after.evidence.cases.at(-1).mode, 'memory')
  assert.equal(gaps.summary.withBehaviorSamples, 1)
  assert.equal(gaps.summary.withStructureSamples, 1)
  assert.deepEqual(gaps.summary.verifiedPathsByType, { signature: 1, prototype: 1, getter: 1, error: 1 })
  assert.equal(report.apis[id].behavior.planned, 7)
  assert.equal(report.summary.behavior.failed, 1)
  assert.equal(report.summary.behavior.referenceFailed, 1)
  assert.deepEqual((await parse('compatibility.json')).tests[1].verifiedApis, [id])
  assert.match(await read('api-gaps.md'), /仅关联 · static · PASS/)
  assert.match(await read('api-gaps.md'), /错误路径已核验 · error · PASS/)
  await assert.rejects(run(t, [{ id: 'bad', verifiedApis: id }]), /verifiedApis/)
  await assert.rejects(run(t, [{ id: 'bad', verificationTypes: ['call'] }]), /verificationTypes/)
})

// 平台常量、原生探测失败和明确缺失不可混淆，非 Android 报告不能沿用 Android 限制。
test('reportSeparatesUnavailableAndPlatformSpecificGaps', async t => {
  const id = 'node:constants.SIGINFO'
  const api = { module: 'node:constants', kind: 'number', constant: 29 }
  const ref = { modules: { 'node:constants': info }, apis: { [id]: api }, platform: 'darwin' }
  const actual = { modules: ref.modules, apis: {}, platform: 'android' }
  const initial = await run(t, [], { reference: ref, target: actual })
  const baseline = await initial.parse('compatibility.json')
  const first = await initial.parse('api-gaps.json')
  assert.equal(first.baseline, null)
  assert.equal(first.summary.transitions, null)
  assert.match(first.rows[0].reason, /Android 没有 SIGINFO/)
  assert.match(await initial.read('api-gaps.md'), /未提供 --baseline/)
  const other = await run(t, [], { reference: ref, target: { ...actual, platform: 'other' }, baseline })
  assert.doesNotMatch((await other.parse('api-gaps.json')).rows[0].reason, /Android/)
  const unavailable = await run(t, [], {
    reference: { ...ref, apis: {}, errors: [{ id: api.module, status: 'error' }] }, target: actual, baseline,
  })
  assert.equal((await unavailable.parse('api-gaps.json')).rows[0].to, 'UNTESTED')
  const limited = await run(t, [], {
    reference: ref, target: { ...actual, apis: { [id]: { ...api, constant: 30 } } }, baseline,
  })
  const gaps = await limited.parse('api-gaps.json')
  assert.deepEqual(gaps.summary.outcomes, { PLATFORM_LIMITED: 1 })
  assert.match(gaps.rows[0].reason, /29 → 30/)
  assert.equal(limited.report.regressions.length, 0)
})

// 带符号键的路径可直接搜索，包含 HTML 或表格分隔符的路径不会破坏文档与离线页面。
test('gapExportsKeepLiteralPathsSafe', async t => {
  const symbol = 'node:path.file_name[Symbol.dispose]'
  const unsafe = 'node:path["<script>|\n[link](https://invalid)"]'
  const { parse, read } = await run(t, [], {
    reference: { ...reference, apis: { [symbol]: method, [unsafe]: method } },
  })
  const md = await read('api-gaps.md')
  assert.ok(md.includes(symbol))
  assert.match(md, /&lt;script&gt;&#124;/)
  assert.doesNotMatch(md, /<script>|\[link\]\(/)
  assert.deepEqual((await parse('api-gaps.json')).rows.map(row => row.id), [symbol, unsafe])
  const page = await read('dashboard.html')
  assert.equal(page.match(/<\/script>/g).length, 2)
})

// 固定缺口集合可与近期回归基线分离。逐路径结构证据不进入行为分母或 JUnit。
test('reportKeepsStructureEvidenceAndBaselinesIndependent', async t => {
  const path = 'node:path.join'
  const structureEvidence = [{
    id: 'structure/' + path, status: 'PASS', category: 'structure',
    reference: { status: 'pass' }, target: { status: 'pass' },
    apis: [path], verifiedApis: [path], verificationTypes: { [path]: 'signature' },
  }]
  const structureSummary = { matched: 1, total: 1, different: 0, errors: 0 }
  const first = await run(t, [], { metadata: { generatedAt: 'first' }, structureEvidence, structureSummary })
  const second = await run(t, [entry('removed')], { metadata: { generatedAt: 'second' }, target: reference })
  const { read, parse, report } = await run(t, [entry('current')], {
    target: reference, baseline: await second.parse('compatibility.json'),
    gapBaseline: await first.parse('compatibility.json'), structureEvidence, structureSummary,
  })
  assert.equal(report.baseline.generatedAt, 'second')
  assert.equal(report.gapBaseline.generatedAt, 'first')
  assert.deepEqual(report.regressions.map(row => row.id), ['removed'])
  assert.equal(report.summary.behavior.planned, 1)
  assert.equal(report.apis[path].behavior.planned, 0)
  const gaps = await parse('api-gaps.json')
  assert.equal(gaps.summary.tracked, 2)
  assert.equal(gaps.summary.withStructureSamples, 1)
  assert.equal(gaps.summary.withBehaviorSamples, 0)
  const row = gaps.rows.find(row => row.id === path)
  assert.equal(row.before.evidence.structure, 1)
  assert.equal(row.after.evidence.structure, 1)
  assert.match(await read('dashboard.html'), /href="structure-evidence.json"/)
  assert.match(await read('api-gaps.md'), /结构操作证据/)
  assert.doesNotMatch(await read('junit.xml'), /structure\//)
})

// 记录用例声明的实验开关和原生入口，不向普通用例补写未指定的运行条件。
test('reportPreservesExecutionConditions', async t => {
  const flags = ['--experimental-network-inspection', '--experimental-storage-inspection']
  const settings = { flags, referenceEntry: 'module', referenceWarnings: 'default' }
  const { read, parse } = await run(t, [{ ...entry('configured'), ...settings }, entry('ordinary')])
  const [configured, ordinary] = (await parse('compatibility.json')).tests
  for (const [name, value] of Object.entries(settings)) {
    assert.deepEqual(configured[name], value)
    assert.equal(Object.hasOwn(ordinary, name), false)
  }
  assert.match(await read('dashboard.html'), /href="error-branches.md"/)
  for (const invalid of [null, '--no-warnings', [1], ['']]) {
    await assert.rejects(run(t, [{ ...entry('invalid'), flags: invalid }]), /flags/)
  }
})

// 分支声明随原始用例保存，只有显式登记的路径才能绑定分支。
test('reportPreservesBranchDeclarations', async t => {
  const id = 'node:repl.start'
  const item = {
    id: 'isolated', apis: [id], verifiedApis: [id], verificationTypes: { [id]: 'call' },
    verifiedBranches: { [id]: 'isolated-default-eval' },
  }
  const { read, parse } = await run(t, [item])
  assert.deepEqual((await parse('compatibility.json')).tests[0].verifiedBranches, item.verifiedBranches)
  assert.match(await read('dashboard.html'), /href="api-audit.md"/)
  assert.match(await read('dashboard.html'), /href="api-review.html"/)
  assert.match(await read('dashboard.html'), /href="api-review.csv"/)
  assert.match(await read('dashboard.html'), /href="global-members.md"/)
  for (const value of [null, [], { [id]: '' }, { unknown: 'fork-ipc' }]) {
    await assert.rejects(run(t, [{ ...item, verifiedBranches: value }]), /verifiedBranches/)
  }
})
