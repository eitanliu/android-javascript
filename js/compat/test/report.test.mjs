import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { compareReflection } from '../reflect.mjs'
import { writeReport } from '../report.mjs'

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
