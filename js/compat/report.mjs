import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compareGaps, evidenceText, gapsMarkdown } from './gaps.mjs'
import { validateGlobalVerification } from './global-members.mjs'
import { testModuleMocksFlag, vmModulesFlag } from './protocol.mjs'

const fields = {
  PASS: 'passed', FAIL: 'failed', ERROR: 'errors', PARTIAL: 'partial', SKIP: 'skipped',
  TIMEOUT: 'timeout', CRASH: 'crash', MISSING: 'missing', STUB: 'stub', UNTESTED: 'untested',
  UNSUPPORTED: 'unsupported', PLATFORM_LIMITED: 'platformLimited', REFERENCE_FAILED: 'referenceFailed',
  UNKNOWN: 'unknown',
}
const skipped = new Set(['SKIP', 'UNSUPPORTED', 'PLATFORM_LIMITED', 'UNTESTED'])
const errors = new Set(['ERROR', 'TIMEOUT', 'CRASH', 'REFERENCE_FAILED', 'UNKNOWN'])
const percentage = (count, total) => total ? Math.round(count * 10000 / total) / 100 : null
const outcome = result => typeof result?.status === 'string' ? result.status.toUpperCase() : undefined
const json = value => JSON.stringify(value, null, 2) + '\n'

// 控制通道中断时单独保存已确认的记录。未确认的项不进入正常报告，也不推定为通过或失败。
export async function writeInterruptedRun(directory, tests, error) {
  const results = error.results ?? []
  const activeId = error.activeId ?? null
  const offset = results.length + Number(activeId !== null)
  const unconfirmedIds = error.unconfirmedIds ?? tests.slice(offset).map(test => test.id)
  const expected = tests.map(test => test.id)
  const received = [...results.map(result => result.id), ...(activeId !== null ? [activeId] : []), ...unconfirmedIds]
  if (!isDeepStrictEqual(received, expected)) throw Error('Interrupted result IDs do not match the plan')
  const archive = join(directory, 'android', 'interrupted')
  const at = new Date().toISOString()
  const file = join(archive, at.replaceAll(':', '-') + '.json')
  await mkdir(archive, { recursive: true })
  await writeFile(file, json({
    interruptedAt: at, planned: tests.length, metadata: error.metadata ?? null,
    error: { name: error.name, message: error.message }, results, activeId, unconfirmedIds,
  }))
  return file
}

function byId(rows) {
  const entries = new Map()
  for (const row of rows) {
    if (!row.id || entries.has(row.id)) throw Error('缺少或重复的用例 ID ' + row.id)
    entries.set(row.id, row)
  }
  return entries
}

// 默认逐字比较，仅在用例显式要求时消除换行符或临时工作目录的差异。
function normalize(text, rules, cwd) {
  if (typeof text !== 'string') return text
  if (rules.includes('eol')) text = text.replace(/\r\n/g, '\n')
  if (rules.includes('cwd') && cwd && !/^(?:[a-z]:)?[\\/]$/i.test(cwd)) {
    for (const path of new Set([JSON.stringify(cwd).slice(1, -1), cwd])) {
      const literal = path.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&')
      text = text.replace(new RegExp(literal + '(?=$|[\\\\/"\\s])', 'g'), '<cwd>')
    }
  }
  return text
}

function compareTest(test, reference, target, metadata, globalRecords) {
  const { id, category = 'behavior', filename, normalize: rules = [], platformReason } = test
  if (!Array.isArray(rules) || rules.some(rule => !['cwd', 'eol'].includes(rule))) {
    throw Error('用例包含未知的规范化规则 ' + id)
  }
  if (test.flags !== undefined && (!Array.isArray(test.flags) ||
      test.flags.some(flag => typeof flag !== 'string' || !flag.trim()))) {
    throw Error('用例的 flags 须为启动参数数组 ' + id)
  }
  if (test.verifiedApis !== undefined && (!Array.isArray(test.verifiedApis) ||
      test.verifiedApis.some(path => typeof path !== 'string' || !path))) {
    throw Error('用例的 verifiedApis 须为 API 路径数组 ' + id)
  }
  if (test.verificationTypes !== undefined && (!test.verificationTypes || typeof test.verificationTypes !== 'object' ||
      Array.isArray(test.verificationTypes) || Object.values(test.verificationTypes).some(type => typeof type !== 'string' || !type))) {
    throw Error('用例的 verificationTypes 须按 API 路径指定核验类型 ' + id)
  }
  if (test.verifiedBranches !== undefined && (!test.verifiedBranches || typeof test.verifiedBranches !== 'object' ||
      Array.isArray(test.verifiedBranches) || Object.entries(test.verifiedBranches).some(([path, branch]) =>
        !test.verifiedApis?.includes(path) || typeof branch !== 'string' || !branch.trim()))) {
    throw Error('用例的 verifiedBranches 须为已核验路径指定非空分支名称 ' + id)
  }
  const experimental = /^node:(?:stream|zlib)\/iter\./
  if (test.verifiedApis?.some(path => experimental.test(path))) {
    throw Error('实验流证据应单独登记到 iterVerificationTypes ' + id)
  }
  validateGlobalVerification(test, globalRecords)
  const declared = test.sourceVerificationTypes
  if (declared !== undefined && (!declared || typeof declared !== 'object' || Array.isArray(declared) ||
      !Object.keys(declared).length || Object.entries(declared).some(([path, type]) =>
        !test.apis?.includes(path) || !['call', 'getter', 'setter', 'factory', 'value', 'error', 'callback', 'constructor', 'absent'].includes(type) ||
        (type === 'absent' && test.verifiedApis?.includes(path)) ||
        path.startsWith('node:test.Mock') && !test.flags?.includes(testModuleMocksFlag)))) {
    throw Error('声明样本须附完整路径、核验类型和对应启动选项 ' + id)
  }
  const iter = test.iterVerificationTypes
  const vm = test.vmVerificationTypes
  if (vm !== undefined && (!vm || typeof vm !== 'object' || Array.isArray(vm) ||
      !test.flags?.includes(vmModulesFlag) || !Object.keys(vm).length ||
      Object.entries(vm).some(([path, type]) => !test.apis?.includes(path) ||
        !/^node:vm\.(?:Module|SyntheticModule|SourceTextModule)(?:\.|$)/.test(path) ||
        !['constructor', 'getter', 'call', 'error'].includes(type)))) {
    throw Error('实验模块证据须按启用选项和实际 VM 路径分别登记 ' + id)
  }
  if (iter !== undefined && (!iter || typeof iter !== 'object' || Array.isArray(iter) ||
      !test.flags?.includes('--experimental-stream-iter') || !Object.keys(iter).length ||
      Object.entries(iter).some(([path, type]) => !experimental.test(path) ||
        !['structure', 'value', 'call', 'error'].includes(type)))) {
    throw Error('用例的 iterVerificationTypes 须在启用实验流时按路径指定核验类型 ' + id)
  }
  const differences = []
  const result = (status, reason) => ({
    id, category, filename, status, reason, differences, normalize: rules,
    ...(platformReason ? { platformReason } : {}),
    ...(test.packageName ? { packageName: test.packageName, packageVersion: test.packageVersion, level: test.level } : {}),
    ...(test.mode ? { mode: test.mode } : {}),
    ...(test.flags?.length ? { flags: [...test.flags] } : {}),
    ...(test.referenceEntry ? { referenceEntry: test.referenceEntry } : {}),
    ...(test.referenceWarnings ? { referenceWarnings: test.referenceWarnings } : {}),
    ...(test.measurement ? { measurement: test.measurement } : {}),
    ...(test.verifiedApis ? { verifiedApis: [...new Set(test.verifiedApis)] } : {}),
    ...(test.verificationTypes ? { verificationTypes: test.verificationTypes } : {}),
    ...(iter ? { iterVerificationTypes: { ...iter } } : {}),
    ...(vm ? { vmVerificationTypes: { ...vm } } : {}),
    ...(declared ? { sourceVerificationTypes: { ...declared } } : {}),
    ...(test.globalVerificationTypes ? { globalVerificationTypes: { ...test.globalVerificationTypes } } : {}),
    ...(test.verifiedBranches ? { verifiedBranches: test.verifiedBranches } : {}),
    modules: [...new Set(test.modules)], apis: [...new Set(test.apis)],
    reference: reference ?? null, target: target ?? null,
  })
  const ref = outcome(reference)
  const actual = outcome(target)
  if (ref === 'SKIP') return result('SKIP', reference.reason || reference.error?.message || test.reason || '原生端跳过')
  if (ref !== 'PASS') {
    return result('REFERENCE_FAILED', reference?.error?.message || reference?.reason || ref || '缺少原生结果')
  }
  if (!target) return result('UNTESTED', '缺少目标结果')
  if (!Object.hasOwn(fields, actual) || actual === 'REFERENCE_FAILED' || actual === 'PLATFORM_LIMITED') {
    return result('UNKNOWN', '无法识别目标状态 ' + target.status)
  }
  if (actual !== 'PASS') {
    return result(actual, target.reason || target.error?.message || test.reason)
  }
  for (const field of [
    'stdout', 'stderr', 'value', 'returnType', 'exitCode', 'assertions', 'error.name', 'error.code', 'error.message',
  ]) {
    const read = row => field.startsWith('error.') ? row.error?.[field.slice(6)] : row[field]
    const expected = read(reference)
    const observed = read(target)
    if (field === 'assertions' && (expected == null || observed == null)) continue
    if (!isDeepStrictEqual(
      normalize(expected, rules, reference.cwd ?? metadata.referenceCwd),
      normalize(observed, rules, target.cwd ?? metadata.targetCwd),
    )) differences.push(field)
  }
  if (!differences.length) return result('PASS')
  // 只允许已声明的平台值不同。类型、日志、退出码或异常不一致仍须报告失败。
  if (platformReason && differences.length === 1 && differences[0] === 'value' &&
      reference.value !== undefined && target.value !== undefined) {
    return result('PLATFORM_LIMITED', platformReason)
  }
  return result('FAIL', differences.join('、') + ' 与原生结果不同')
}

function behavior(rows) {
  const counts = Object.fromEntries(Object.values(fields).map(field => [field, 0]))
  let executed = 0
  for (const row of rows) {
    counts[fields[row.status]]++
    // 已运行且有可比的基准才进入行为分母。平台用例实际跑出差异也保留在分母中。
    if (outcome(row.reference) === 'PASS' &&
        ['PASS', 'FAIL', 'ERROR', 'TIMEOUT', 'CRASH', 'PARTIAL'].includes(outcome(row.target))) {
      executed++
    }
  }
  return {
    ...counts, skip: counts.skipped, planned: rows.length, executed,
    passRate: percentage(counts.passed, executed), coverageRate: percentage(counts.passed, rows.length),
  }
}

function structure(summary) {
  return {
    ...summary,
    presenceRate: percentage(summary.present, summary.total),
    shapeRate: percentage(summary.matched, summary.total),
  }
}

function evidence(rows, field) {
  const links = new Map()
  for (const row of rows) {
    for (const id of row[field]) {
      if (!links.has(id)) links.set(id, [])
      links.get(id).push(row)
    }
  }
  return links
}

function annotate(entries, links, includeCounts) {
  return Object.fromEntries(Object.entries(entries).map(([id, item]) => {
    const linked = links.get(id) ?? []
    const counts = behavior(linked)
    return [id, {
      ...item, tests: linked.map(test => test.id),
      behavior: includeCounts ? counts : { planned: counts.planned, passed: counts.passed, executed: counts.executed },
    }]
  }))
}

// 分开记录基准变化和目标退步。上游删除的 API 不当作目标缺项，原有成功测试退出计划则要提醒。
function history(baseline, modules, apis, tests, sources) {
  const regressions = []
  const changes = {}
  if (!baseline) return { baseline: null, changes, regressions }
  if (baseline.schemaVersion !== 1 || !baseline.apis || !baseline.modules || !Array.isArray(baseline.tests)) {
    throw Error('基线须为同版格式的 compatibility.json')
  }
  const before = byId(baseline.tests)
  const now = byId(tests)
  const regress = (scope, id, from, to, reason) => regressions.push({ scope, id, from, to, reason })
  for (const [id, old] of before) {
    const current = now.get(id)
    if (old.status === 'PASS' && current?.status !== 'PASS') {
      regress('behavior', id, old.status, current?.status ?? 'REMOVED', current?.reason ?? '原通过用例不再通过')
    }
  }
  changes.tests = {
    added: [...now.keys()].filter(id => !before.has(id)),
    removed: [...before.keys()].filter(id => !now.has(id)),
    changed: [...now.keys()].filter(id => before.has(id) && before.get(id).status !== now.get(id).status),
  }
  if (baseline.sources && sources) {
    const common = Object.keys(sources).filter(id => Object.hasOwn(baseline.sources, id))
    changes.sources = {
      added: Object.keys(sources).filter(id => !Object.hasOwn(baseline.sources, id)),
      removed: Object.keys(baseline.sources).filter(id => !Object.hasOwn(sources, id)),
      changed: common.filter(id => sources[id].digest !== baseline.sources[id].digest),
      deprecated: common.filter(id => sources[id].deprecated && !baseline.sources[id].deprecated),
    }
  }
  for (const [scope, current] of Object.entries({ modules, apis })) {
    const previous = baseline[scope]
    const added = Object.keys(current).filter(id => !Object.hasOwn(previous, id))
    const removed = Object.keys(previous).filter(id => !Object.hasOwn(current, id))
    const changed = []
    const deprecated = []
    const targetChanged = []
    const retired = entry => entry?.deprecated === true || entry?.stability === 0 || entry?.stability === 'deprecated'
    for (const [id, item] of Object.entries(current)) {
      if (!Object.hasOwn(previous, id)) continue
      const old = previous[id]
      if (!isDeepStrictEqual(old.reference, item.reference)) changed.push(id)
      if (!retired(old.reference) && retired(item.reference)) deprecated.push(id)
      if (!isDeepStrictEqual(old.target, item.target)) targetChanged.push(id)
      if ((old.status === 'PASS' && item.status !== 'PASS') ||
          (['PARTIAL', 'PLATFORM_LIMITED'].includes(old.status) && item.status === 'MISSING')) {
        regress(scope, id, old.status, item.status, item.differences?.join('、') || '导出结构发生退步')
      }
    }
    changes[scope] = { added, removed, changed, deprecated, targetChanged }
  }
  return { baseline: baseline.metadata ?? {}, changes, regressions }
}

function xml(text) {
  return String(text).toWellFormed()
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '\uFFFD')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function junit(tests) {
  let skippedCount = 0
  let errorCount = 0
  let failureCount = 0
  let totalMs = 0
  const entries = tests.map(row => {
    const elapsed = row.target?.durationMs
    const ms = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0
    totalMs += ms
    const start = '<testcase name="' + xml(row.id) + '" classname="' + xml(row.category) + '" time="' + ms / 1000 + '"'
    if (row.status === 'PASS') return start + '/>'
    const skip = skipped.has(row.status)
    const tag = skip ? 'skipped' : errors.has(row.status) ? 'error' : 'failure'
    if (skip) skippedCount++
    else if (tag === 'error') errorCount++
    else failureCount++
    const detail = '<' + tag + ' type="' + row.status + '" message="' + xml(row.reason ?? row.status) + '"'
    const outcome = skip ? detail + '/>' : detail + '>' + xml(json(row)) + '</' + tag + '>'
    return start + '>' + outcome + '</testcase>'
  })
  const attrs = ' tests="' + entries.length + '" failures="' + failureCount + '" errors="' + errorCount +
    '" skipped="' + skippedCount + '" time="' + totalMs / 1000 + '"'
  return '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites' + attrs + '>\n<testsuite name="Node.js"' +
    attrs + '>\n' + entries.join('\n') + '\n</testsuite>\n</testsuites>\n'
}

// 报告可直接从磁盘打开。数据放在非执行脚本里，测试输出和模块名只用 textContent 写入页面。
function dashboard(report, gaps) {
  const { sources, structureEvidence, ...display } = report
  display.gapSummary = gaps.summary
  display.gaps = [...gaps.rows, ...gaps.newGaps].map(row => ({
    ...row, status: row.to, samples: evidenceText(row.after.evidence),
    differences: [...new Set([...(row.before?.differences ?? []), ...row.after.differences].map(item => item.field))],
  }))
  const data = JSON.stringify(display).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Node.js 兼容性报告</title>
<style>
:root {
  --page:#f2f5f7; --panel:#fff; --text:#142838; --muted:#526575; --line:#dbe4e9;
  --accent:#08665c; --soft:#e1f3ed; --warn:#8d4606; --warn-bg:#fff0dd; --fail:#b22b42; --fail-bg:#fce5e9;
}
@media (prefers-color-scheme:dark) {
  :root {
    --page:#101a21; --panel:#18262f; --text:#e8f0f4; --muted:#adc0ca; --line:#30434e;
    --accent:#74dfce; --soft:#193d3c; --warn:#ffbf79; --warn-bg:#492e1f; --fail:#ff9ba8; --fail-bg:#492831;
  }
}
* { box-sizing:border-box }
body { margin:0; background:var(--page); color:var(--text); font:15px/1.6 system-ui,sans-serif; font-variant-numeric:tabular-nums }
main { margin:auto; padding:36px 24px; max-width:1320px }
header,.line,nav,footer { display:flex; flex-wrap:wrap; align-items:center; gap:12px }
header,footer { justify-content:space-between }
h1 { margin:0; font-size:clamp(24px,3.2vw,36px); letter-spacing:-.03em }
p { margin:4px 0; color:var(--muted) }
a,summary,button { color:var(--accent); cursor:pointer }
a { text-underline-offset:4px }
button,input,select { font:inherit; color:inherit; border:1px solid var(--line); border-radius:8px; background:var(--panel); padding:7px 12px }
button:hover:not(:disabled),button[aria-pressed=true] { color:var(--accent); background:var(--soft); border-color:var(--accent) }
button:disabled { opacity:.5; cursor:auto }
#cards { display:grid; grid-template-columns:repeat(4,1fr); gap:16px; margin:26px 0 14px }
article,section { border:1px solid var(--line); border-radius:16px; background:var(--panel); overflow:hidden }
article { padding:18px 20px; color:var(--muted) }
strong { color:var(--text); display:block; font-size:30px; font-weight:650; letter-spacing:-.02em }
.track { height:6px; border-radius:6px; background:var(--line); display:block; margin-top:6px; overflow:hidden; width:100% }
.fill { display:block; height:100%; background:var(--accent) }
#counts,.label { color:var(--muted); font-size:14px }
#counts { margin:16px 0 6px; overflow-wrap:anywhere }
section { margin:22px 0 }
nav,#filters,footer { padding:16px 20px }
nav { border-bottom:1px solid var(--line); gap:8px }
nav button { font-weight:600; border-color:transparent }
#filters { display:flex; flex-wrap:wrap; gap:10px }
input { flex:1 1 210px; min-width:0 }
select { max-width:100% }
.scroll { overflow:auto }
table { width:100%; border-collapse:collapse; text-align:left; min-width:760px; table-layout:fixed }
th,td { padding:12px 20px; vertical-align:top; overflow-wrap:anywhere; border-bottom:1px solid var(--line) }
th { font-size:13px; background:var(--page); color:var(--muted); font-weight:600 }
th:first-child { width:32% }
th:nth-child(2) { width:15% }
td summary { font:14px/1.55 ui-monospace,monospace; font-weight:600 }
tr:hover { background:var(--page) }
.detail pre { margin:8px 0; font:13px/1.6 ui-monospace,monospace; white-space:pre-wrap; max-height:380px; overflow:auto }
.tag { display:inline-block; color:var(--muted); background:var(--page); padding:3px 8px; font-size:13px; font-weight:600; border-radius:6px }
.good { color:var(--accent); background:var(--soft) }
.bad { color:var(--fail); background:var(--fail-bg) }
.warn { color:var(--warn); background:var(--warn-bg) }
small { display:block; font-size:13px; color:var(--muted); margin-top:5px }
@media (max-width:840px) {
  main { padding:20px 12px }
  #cards { grid-template-columns:repeat(2,1fr); gap:10px }
  article,nav,#filters,footer { padding:12px }
  strong { font-size:24px }
  nav { gap:4px }
  button,select { padding:6px 10px }
}
</style>
</head>
<body>
<main>
  <header>
    <div><h1>Node.js 兼容性报告</h1><p id="versions"></p></div>
    <div class="line">
      ${report.structureSummary ? '<a href="structure-evidence.json">结构操作证据</a>' : ''}
      <a href="api-review.html">全量复核</a><a href="api-review.csv">逐项表格</a>
      <a href="global-members.md">全局静态与原型成员</a>
      <a href="iter-report.md">实验流模块</a>
      <a href="returned-objects.md">工厂返回对象</a><a href="declarations.md">文档与类型声明</a>
      <a href="api-audit.md">运行条件与人工复核</a><a href="error-branches.md">错误分支</a><a href="api-gaps.md">逐项说明</a>
      <a href="api-boundaries.json">边界记录</a><a href="api-gaps.json">缺口 JSON</a>
      <a href="compatibility.json">完整 JSON</a><a href="junit.xml">JUnit XML</a>
    </div>
  </header>
  <div id="cards"></div>
  <p id="counts"></p>
  <p class="label">结构仅核对可见导出，行为由独立用例判定。计划通过率保留跳过、平台限制和未测项。点击行名查看两端记录。</p>
  <p class="label" id="gapNote" hidden></p>
  <section>
    <nav aria-label="报告视图"></nav>
    <div id="filters">
      <input id="query" type="search" aria-label="搜索名称和差异" placeholder="搜索模块、API、用例或差异">
      <select id="group" aria-label="按模块筛选"></select>
      <select id="category" aria-label="按用例类别筛选" hidden></select>
      <select id="prior" aria-label="按基线状态筛选" hidden></select>
      <select id="status" aria-label="按判定筛选"></select>
    </div>
    <div class="scroll">
      <table><thead></thead><tbody></tbody></table>
    </div>
    <footer>
      <span class="label" id="total" aria-live="polite"></span>
      <div class="line"><button id="prev">上一页</button><button id="next">下一页</button></div>
    </footer>
  </section>
  <footer>
    <span class="label" id="stamp"></span>
    <div class="line"><a href="missing-api.json">缺失 API</a><a href="behavior-diff.json">行为差异</a><a href="regression.json">回归详情</a></div>
  </footer>
  <noscript>请启用 JavaScript 筛选报告，或直接打开上面的完整 JSON 文件。</noscript>
</main>
<script id="results" type="application/json">${data}</script>
<script>(${renderDashboard.toString()})()</script>
</body>
</html>
`
}

// 只渲染当前页，展开时再格式化两端数据。此函数会随单文件报告运行，不依赖 Node.js。
function renderDashboard() {
  const $ = selector => document.querySelector(selector)
  const create = (tag, text, className) => {
    const element = document.createElement(tag)
    if (text != null) element.textContent = text
    if (className) element.className = className
    return element
  }
  const { summary, metadata, apis, modules, tests, boundaries, regressions, baseline,
    gaps, gapSummary, gapBaseline, structureSummary } = JSON.parse($('#results').textContent)
  const { behavior } = summary
  const fmt = value => value == null ? '—' : value.toLocaleString('zh-CN')
  const ratio = (count, total) => fmt(count) + ' / ' + fmt(total)
  const join = items => items.filter(Boolean).join('  ·  ')
  const bar = (count, total) => {
    const track = create('span', null, 'track')
    const fill = create('span', null, 'fill')
    fill.style.width = (total ? count * 100 / total : 0) + '%'
    track.append(fill)
    return track
  }
  $('#versions').textContent = join([
    'Node.js ' + (metadata.referenceVersion ?? '—'), metadata.platform,
    metadata.sdk ? 'API ' + metadata.sdk : '', metadata.arch, metadata.targetVersion,
  ])
  $('#stamp').textContent = join([metadata.suite, metadata.generatedAt])
  function metric(label, rate, count, total) {
    const card = create('article', label)
    card.append(create('strong', rate == null ? '—' : rate + '%'), bar(count, total), create('small', ratio(count, total)))
    $('#cards').append(card)
  }
  metric('API 存在率', summary.apis.presenceRate, summary.apis.present, summary.apis.total)
  metric('结构匹配率', summary.apis.shapeRate, summary.apis.matched, summary.apis.total)
  metric('行为通过率', behavior.passRate, behavior.passed, behavior.executed)
  metric('计划通过率', behavior.coverageRate, behavior.passed, behavior.planned)
  const labels = {
    PASS: '通过', PARTIAL: '部分匹配', MISSING: '缺失', FAIL: '不一致', ERROR: '执行错误',
    TIMEOUT: '超时', CRASH: '崩溃', SKIP: '跳过', UNSUPPORTED: '不支持', UNTESTED: '未测',
    REFERENCE_FAILED: '基准异常', PLATFORM_LIMITED: '平台受限', UNKNOWN: '未知状态',
    STUB: '占位实现', REMOVED: '已移除', NEW: '基线未列出',
  }
  const groups = { official: '官方', behavior: '行为', differential: '差异', integration: '集成', platform: '平台', npm: 'npm', boundary: '边界观察' }
  const label = (status, kind) => {
    if (kind === 'boundaries' && status === 'PASS') return '边界一致'
    return status === 'PASS' && kind !== 'tests' ? '结构一致' : labels[status] ?? status
  }
  const categoryName = category => Object.hasOwn(groups, category) ? groups[category] : category
  const badge = (status, kind) => {
    const color = status === 'PASS' ? 'good' : ['UNTESTED', 'SKIP', 'UNSUPPORTED'].includes(status) ? '' :
      ['PLATFORM_LIMITED', 'PARTIAL'].includes(status) ? 'warn' : 'bad'
    return create('span', label(status, kind), 'tag ' + color)
  }
  const summaryItems = [
    '模块及全局对象 ' + ratio(summary.modules.present, summary.modules.total),
    '缺失 API ' + fmt(summary.apis.missing),
    '结构未测 ' + fmt(summary.apis.untested),
    baseline ? '回归 ' + regressions.length : '未提供回归基线',
  ]
  if (metadata.official?.discovered != null) {
    summaryItems.push('纳入官方测试 ' + ratio(metadata.official.selected, metadata.official.discovered))
  }
  if (structureSummary) summaryItems.push('结构操作一致 ' + ratio(structureSummary.matched, structureSummary.total))
  if (boundaries.length) summaryItems.push('另行观察边界 ' + fmt(boundaries.length) + ' 项')
  for (const [key, count] of Object.entries(Object.groupBy(tests, row => row.status))) {
    if (key !== 'PASS') summaryItems.push(label(key, 'tests') + ' ' + count.length)
  }
  $('#counts').textContent = join(summaryItems)
  const samples = gapSummary.behaviorBreakdown
  $('#gapNote').textContent = (gapBaseline
    ? '缺口基线 ' + join([gapBaseline.referenceVersion, gapBaseline.generatedAt]) + ' 追踪 ' + fmt(gapSummary.tracked) + ' 项，仍缺失或部分匹配 ' +
      fmt(gapSummary.remaining) + ' 项，另有 ' + fmt(gapSummary.newGaps) + ' 项新进入缺口。'
    : '未提供基线，仅列本次缺失或部分匹配的路径。') +
    '有行为样本的路径共 ' + fmt(gapSummary.withBehaviorSamples) + ' 条，其中仅错误或借用其他接收者的有 ' +
    fmt(samples.errorOnly + samples.borrowedOnly + samples.errorAndBorrowed) + ' 条。已核验只表示对应样本双端通过。'

  const entries = table => Object.entries(table).map(([id, item]) => ({ id, ...item }))
  const views = {
    modules: ['模块', entries(modules), ['模块或全局对象', '加载结构', 'API 存在', '结构匹配', '行为通过 / 计划']],
    apis: ['API', entries(apis), ['API 标识', '结构', '参考类型', '目标类型', '关联通过 / 计划']],
    tests: ['行为用例', tests, ['用例', '判定', '类别', '目标耗时', '说明']],
    boundaries: ['边界观察', boundaries, ['用例', '判定', '类别', '目标耗时', '条件与限制']],
    gaps: ['缺口追踪', gaps, ['API 标识', '本次结构', '基线结构', '本次差异或说明', '用例证据']],
    regressions: ['回归', regressions, ['项目', '范围', '基线', '本次', '说明']],
  }
  const query = $('#query')
  const group = $('#group')
  const status = $('#status')
  const category = $('#category')
  const prior = $('#prior')
  const limit = 40
  let kind = 'modules'
  let page = 0

  function options(select, title, values, display) {
    select.replaceChildren(new Option(title, ''))
    for (const value of [...new Set(values)].sort()) select.add(new Option(display(value), value))
  }
  const allModules = Object.keys(modules).concat(tests.flatMap(test => test.modules), gaps.map(row => row.module))
  options(group, '全部模块', allModules, value => value)
  options(category, '全部类别', Object.keys(summary.categories), categoryName)
  options(prior, '全部基线状态', gaps.map(row => row.from).filter(Boolean), value => label(value, 'gaps'))
  const type = entry => entry ? entry.kind + (entry.arity == null ? '' : ' (' + entry.arity + ')') : '—'
  const progress = (count, total) => {
    const cell = create('td', total ? ratio(count, total) : '未测')
    if (total) cell.append(bar(count, total))
    return cell
  }
  const tbody = $('tbody')
  function renderRow(item) {
    const row = create('tr')
    const detail = create('tr', null, 'detail')
    detail.hidden = true
    const cell = create('td')
    const expander = create('details')
    expander.append(create('summary', item.id))
    expander.ontoggle = () => {
      detail.hidden = !expander.open
      if (detail.hidden || detail.firstChild) return
      const full = create('td')
      full.colSpan = 5
      full.append(create('pre', JSON.stringify(item, null, 2)))
      detail.append(full)
    }
    cell.append(expander)
    row.append(cell)
    if (kind === 'regressions') {
      const scope = item.scope === 'behavior' ? 'tests' : item.scope
      row.append(create('td', views[scope][0]), create('td', label(item.from, scope)),
        create('td', label(item.to, scope)), create('td', item.reason))
    } else {
      const mark = create('td')
      mark.append(badge(item.status, kind))
      row.append(mark)
      if (kind === 'gaps') {
        if (item.differences.length) cell.append(create('small', item.differences.join('、')))
        const samples = create('td', item.samples.length ? null : '未关联')
        for (const sample of item.samples) samples.append(create('small', sample))
        row.append(create('td', item.from ? label(item.from, kind) : '未提供'), create('td', item.reason), samples)
      } else if (kind === 'tests' || kind === 'boundaries') {
        if (item.modules.length) cell.append(create('small', item.modules.join('、')))
        const duration = item.target?.durationMs
        const levels = { import: '导入', basic: '基础调用', scenario: '应用场景', suite: '包内测试' }
        const label = categoryName(item.category) + (item.level ? ' · ' + (levels[item.level] ?? item.level) : '')
        row.append(create('td', label),
          create('td', duration == null ? '—' : fmt(duration) + ' ms'), create('td', item.reason || item.platformReason || '—'))
      } else {
        if (item.differences.length) cell.append(create('small', item.differences.join('、')))
        if (kind === 'modules') {
          row.append(progress(item.present, item.total), progress(item.matched, item.total))
        } else {
          row.append(create('td', type(item.reference)), create('td', type(item.target)))
        }
        row.append(progress(item.behavior.passed, item.behavior.planned))
      }
    }
    tbody.append(row, detail)
  }
  function render() {
    const needle = query.value.toLowerCase().trim()
    const filtered = views[kind][1].filter(item => {
      if (status.value && (item.status ?? item.to) !== status.value) return false
      if (prior.value && item.from !== prior.value) return false
      if (category.value && item.category !== category.value) return false
      if (group.value && !(item.modules ?? [item.module ?? item.id]).includes(group.value)) return false
      return !needle || [item.id, item.reason, item.platformReason, item.filename, ...(item.differences ?? []), ...(item.apis ?? []),
        ...(item.samples ?? []), ...(item.verifiedApis ?? [])]
        .some(text => text?.toLowerCase().includes(needle))
    })
    tbody.replaceChildren()
    const start = page * limit
    for (const item of filtered.slice(start, start + limit)) renderRow(item)
    if (!filtered.length) {
      const row = create('tr')
      const empty = create('td', !baseline && kind === 'regressions' ? '未提供回归基线' : '没有符合条件的记录')
      empty.colSpan = 5
      row.append(empty)
      tbody.append(row)
    }
    $('#prev').disabled = !page
    $('#next').disabled = start + limit >= filtered.length
    $('#total').textContent = '共 ' + fmt(filtered.length) + ' 项' +
      (filtered.length ? '，第 ' + (start + 1) + '–' + Math.min(start + limit, filtered.length) + ' 项' : '')
  }
  function resetPage() {
    page = 0
    render()
  }
  function activate(key) {
    kind = key
    query.value = ''
    if (key === 'regressions') group.value = ''
    group.hidden = key === 'regressions'
    category.value = ''
    category.hidden = key !== 'tests'
    prior.value = ''
    prior.hidden = key !== 'gaps' || !gapBaseline
    $('#gapNote').hidden = key !== 'gaps'
    const [, rows, headings] = views[key]
    options(status, '全部判定', rows.map(row => row.status ?? row.to), value => label(value, key))
    for (const button of $('nav').children) button.setAttribute('aria-pressed', button.value === key)
    const head = create('tr')
    for (const heading of headings) head.append(create('th', heading))
    $('thead').replaceChildren(head)
    resetPage()
  }
  for (const [key, [caption, rows]] of Object.entries(views)) {
    const button = create('button', caption + ' ' + fmt(rows.length))
    button.value = key
    button.onclick = () => activate(key)
    $('nav').append(button)
  }
  for (const input of [query, group, status, category, prior]) input.oninput = resetPage
  $('#prev').onclick = () => { page--; render() }
  $('#next').onclick = () => { page++; render() }
  activate('modules')
}

/** 汇总一批计划用例。基线使用前一次 compatibility.json，结果按 ID 而非执行顺序配对。 */
export async function writeReport(directory, {
  reference, target, comparison, tests, referenceResults, targetResults, baseline, metadata = {}, sourceApis,
  structureEvidence, structureSummary, gapBaseline = baseline,
  boundaries = [], referenceBoundaries = [], targetBoundaries = [],
}) {
  const refs = byId(referenceResults)
  const targets = byId(targetResults)
  const records = reference.globalMembers?.records
  const rows = [...byId(tests).values()].map(test =>
    compareTest(test, refs.get(test.id), targets.get(test.id), metadata, records))
  const referenceChecks = byId(referenceBoundaries)
  const targetChecks = byId(targetBoundaries)
  const checks = [...byId(boundaries).values()].map(test =>
    compareTest(test, referenceChecks.get(test.id), targetChecks.get(test.id), metadata, records))
  const modules = annotate(comparison.modules, evidence(rows, 'modules'), true)
  const apis = annotate(comparison.apis, evidence(rows, 'apis'), false)
  const version = {
    schemaVersion: 1,
    metadata: {
      generatedAt: new Date().toISOString(),
      referenceVersion: reference.version ?? referenceResults[0]?.runtimeVersion,
      targetVersion: target.version ?? targetResults[0]?.runtimeVersion,
      platform: target.platform ?? targetResults[0]?.platform,
      arch: target.arch,
      ...metadata,
    },
  }
  // 文档、签名和弃用状态可能在导出结构不变时更新。完整条目保留在独立清单，摘要用于跨版本对照。
  const sources = sourceApis && Object.fromEntries(Object.entries(sourceApis).map(([id, item]) => [
    id, {
      deprecated: item.stability === 0 || item.stability === 'deprecated' || item.deprecated === true,
      digest: createHash('sha256').update(JSON.stringify(item)).digest('hex'),
    },
  ]))
  const regression = history(baseline, modules, apis, rows, sources)
  const summary = {
    modules: structure(comparison.summary.modules), apis: structure(comparison.summary.apis),
    behavior: behavior(rows),
    boundaries: behavior(checks),
    categories: Object.fromEntries(Object.entries(Object.groupBy(rows, row => row.category))
      .map(([category, cases]) => [category, behavior(cases)])),
    regressions: regression.regressions.length,
  }
  const report = {
    ...version, summary, modules, apis, tests: rows, sources, extra: comparison.extra ?? [], ...regression,
    structureEvidence, structureSummary,
    boundaries: checks,
    probeErrors: { reference: reference.errors ?? [], target: target.errors ?? [] },
  }
  const missing = entries => Object.keys(entries).filter(id => entries[id].status === 'MISSING')
  const gaps = compareGaps(gapBaseline, report)
  report.gapBaseline = gaps.baseline
  const files = {
    'compatibility.json': json(report),
    'api-boundaries.json': json({ ...version, summary: summary.boundaries, tests: checks }),
    'missing-api.json': json({ ...version, modules: missing(modules), apis: missing(apis) }),
    'behavior-diff.json': json({ ...version, summary: summary.behavior, tests: rows.filter(row => row.status !== 'PASS') }),
    'regression.json': json({ ...version, ...regression }),
    'api-gaps.json': json(gaps),
    'api-gaps.md': gapsMarkdown(gaps),
    'junit.xml': junit(rows),
    'dashboard.html': dashboard(report, gaps),
  }
  await mkdir(directory, { recursive: true })
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(directory, name), text)))
  return report
}
