import { isDeepStrictEqual } from 'node:util'

const tracked = new Set(['MISSING', 'PARTIAL'])
const labels = {
  MISSING: '缺失', PARTIAL: '部分匹配', PASS: '结构一致', PLATFORM_LIMITED: '平台受限',
  UNTESTED: '未测', REMOVED: '已退出原生清单', NEW: '基线未列出', UNKNOWN: '状态未知',
}
const names = {
  kind: '类型', arity: '函数 length', enumerable: '可枚举', configurable: '可配置',
  writable: '可写', getter: '取值器', setter: '设值器', prototypeDepth: '原型链深度',
  constant: '常量值', cjs: 'CommonJS 导出', esm: 'ESM 导出', esmKind: 'ESM 类型', esmArity: 'ESM 函数 length',
}
const checks = {
  behavior: '行为样本', call: '调用', getter: '读取', setter: '写入', constructor: '构造',
  borrowed: '借用其他接收者调用', warning: '警告',
  error: '错误路径', event: '事件', value: '值', prototype: '原型', signature: '签名', descriptor: '描述符',
}
const structureOnly = new Set(['prototype', 'signature', 'descriptor'])
const get = (source, id) => source && Object.hasOwn(source, id) ? source[id] : undefined
const label = status => get(labels, status) ?? status
const outcome = result => typeof result?.status === 'string' ? result.status.toUpperCase() : null
const count = (rows, condition) => rows.filter(condition).length
const tally = rows => Object.fromEntries(Object.entries(Object.groupBy(rows, row => row.to))
  .map(([name, entries]) => [name, entries.length]))

// 静态引用和显式核验独立记录。关联用例通过只能说明用例通过，不能推断该路径被执行。
function indexEvidence(tests) {
  const linked = new Map()
  for (const test of tests) {
    const declared = new Set(test.verifiedApis)
    const paths = new Set(test.apis)
    for (const id of new Set([...paths, ...declared])) {
      const type = declared.has(id) ? get(test.verificationTypes, id) ?? 'behavior' : null
      const reference = outcome(test.reference)
      const target = outcome(test.target)
      const verified = declared.has(id) && test.status === 'PASS' && reference === 'PASS' && target === 'PASS'
      if (!linked.has(id)) linked.set(id, [])
      linked.get(id).push({
        id: test.id, status: test.status, category: test.category, mode: test.mode,
        ...(test.flags?.length ? { flags: test.flags } : {}),
        ...(test.verifiedBranches?.[id] ? { branch: test.verifiedBranches[id] } : {}),
        ...(test.measurement ? { measurement: test.measurement } : {}),
        linked: paths.has(id), type, reference, target, verified,
      })
    }
  }
  return linked
}

function evidenceFor(entries = []) {
  const verified = entries.filter(item => item.verified)
  return {
    linked: count(entries, entry => entry.linked),
    behavior: count(verified, item => !structureOnly.has(item.type)),
    structure: count(verified, item => structureOnly.has(item.type)),
    verifiedTypes: [...new Set(verified.map(entry => entry.type))],
    cases: entries,
  }
}

function sampleCounts(rows) {
  const counts = Object.create(null)
  for (const { after } of rows) {
    for (const type of after.evidence.verifiedTypes) counts[type] = (counts[type] ?? 0) + 1
  }
  return counts
}

// 同一路径可能先借用方法验证，再用真实接收者调用。只按已通过且可说明的最完整样本计一次。
function behaviorBreakdown(rows) {
  const counts = { direct: 0, errorOnly: 0, warningOnly: 0, borrowedOnly: 0, errorAndBorrowed: 0, none: 0 }
  for (const { after } of rows) {
    const types = after.evidence.verifiedTypes.filter(type => !structureOnly.has(type))
    if (!types.length) counts.none++
    else if (types.some(type => !['error', 'warning', 'borrowed'].includes(type))) counts.direct++
    else if (types.includes('error') && types.includes('borrowed')) counts.errorAndBorrowed++
    else if (types.includes('error')) counts.errorOnly++
    else if (types.includes('borrowed')) counts.borrowedOnly++
    else counts.warningOnly++
  }
  return counts
}

function version(report) {
  if (!report) return null
  const metadata = report.metadata ?? {}
  const { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection } = metadata
  return { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection, tests: report.tests.length }
}

// 仅解释本次实际缺失的 Android 路径。更换平台或导出后不沿用旧结论。
function androidBoundary(id, row) {
  if (id === 'node:process.mainModule' && row.status === 'PARTIAL' && row.differences.includes('kind') &&
      row.reference.kind === 'object' && row.target.kind === 'undefined') {
    return '原生执行器有 CommonJS 入口模块，Android 直接求值时没有主模块。'
  }
  if (row.status === 'PARTIAL' && row.differences.includes('constant')) {
    if (id === 'node:buffer.constants.MAX_LENGTH') return '当前 Buffer 实现的长度上限与参考运行时不同。'
    if (id.endsWith('.constants.OPENSSL_VERSION_NUMBER') || id === 'node:constants.OPENSSL_VERSION_NUMBER') {
      return '系统 TLS 提供程序的兼容宏与参考端 OpenSSL 版本号不同。'
    }
  }
  if (row.status !== 'MISSING') return
  if (id === 'node:constants.SIGINFO' || id === 'node:os.constants.signals.SIGINFO') {
    return 'Android 没有 SIGINFO。信号 29 已用于 SIGIO 和 SIGPOLL。'
  }
  if (id.startsWith('node:inspector.') || id.startsWith('node:inspector/promises.')) {
    if (id.endsWith('.open')) return '系统引擎未公开远程调试端口，脚本内会话不能启动原生调试服务。'
    if (id.endsWith('.close')) return '当前会话没有可关闭的原生调试服务，本地 Session 由 disconnect 释放。'
    return '该功能需要系统引擎公开对应的调试协议能力。'
  }
  if (id === 'node:tls.TLSSocket.prototype.getFinished') return '系统 TLS 接口未公开本端 Finished 验证数据。'
  if (id === 'node:tls.TLSSocket.prototype.getPeerFinished') return '系统 TLS 接口未公开对端 Finished 验证数据。'
  if (id.startsWith('node:process.release.')) {
    return '默认会话保留 Android 运行库身份。可选 useNodeReleaseMetadata 使用构建时 Node.js 发行信息。'
  }
  if (id === 'node:process.noProcessWarnings') return '该字段随 --no-warnings 启动选项设置，默认会话未启用。'
  if (id === 'node:vm.Script.prototype.createCachedData' || id === 'node:v8.cachedDataVersionTag') {
    return '系统引擎未提供可导出的 V8 编译缓存与对应版本标记。'
  }
  if (id === 'node:vm.measureMemory') return '系统引擎未提供按 JavaScript 上下文归属的内存测量。'
  if (id.startsWith('node:worker_threads.Worker.prototype.')) {
    if (id.endsWith('.cpuUsage')) return '系统会话没有单个 Worker 的 CPU 用量计数，应用及主线程计数无法表示子实例的消耗。'
    if (id.endsWith('.getHeapStatistics')) return '系统只提供堆上限配置，父会话无法读取子实例的实际堆统计。'
    if (id.endsWith('.getHeapSnapshot')) return '系统没有可以向父端流式交付的 Worker 堆快照。'
    if (id.endsWith('.startCpuProfile')) return '父会话不能为指定子实例开启 CPU 调用栈采样。'
    if (id.endsWith('.startHeapProfile')) return '父会话不能为指定子实例开启堆分配采样。'
  }
  if (!id.startsWith('node:v8.')) return
  if (id.includes('.GCProfiler')) return '系统引擎未公开垃圾回收采样器和回收事件。'
  if (id === 'node:v8.setFlagsFromString') return '宿主不能修改系统 V8 引擎的启动参数。'
  if (id === 'node:v8.isStringOneByteRepresentation') return '脚本可见字符内容，无法查询 V8 内部字符串存储格式。'
  if (id === 'node:v8.promiseHooks') return '系统引擎未公开 Promise 创建和结算的生命周期钩子。包装 then 无法观测 await 隐式创建的 Promise。'
  if (id === 'node:v8.queryObjects') return '系统引擎未提供遍历堆中存活对象的接口。'
  if (id === 'node:v8.startCpuProfile') return '系统引擎未公开 CPU 采样器。'
  if (id.endsWith('Coverage')) return '系统不提供 V8 原生代码覆盖率采集控制，不能生成、重置或停止收集真实覆盖数据。'
  if (id === 'node:v8.setHeapSnapshotNearHeapLimit') return '引擎只报告已发生的终止，不能在达到堆上限前注册快照回调。'
  if (id === 'node:v8.getHeapSnapshot') return '系统引擎没有导出当前堆对象和引用图的快照流。'
  if (id === 'node:v8.writeHeapSnapshot') return '即使有写入目录授权，仍无可保存的引擎堆快照。'
  if (id === 'node:v8.getHeapSpaceStatistics') return '系统未公开 V8 各堆分区的用量和可用容量。'
  if (id === 'node:v8.getHeapCodeStatistics') return '系统未公开编译代码、字节码和相关元数据的实际用量。'
  if (id === 'node:v8.getCppHeapStatistics') return '系统未公开 V8 管理的 C++ 堆统计。'
  if (id === 'node:v8.getHeapStatistics') return '系统只允许配置实例堆上限，宿主应用的 Java 堆统计无法表示 V8 堆。'
}

const format = value => value === undefined ? '未采集' : JSON.stringify(value)

function fields(row) {
  return (row?.differences ?? []).map(field => ({
    field, reference: get(row.reference, field), target: get(row.target, field),
  }))
}

function describe(items) {
  return items.map(({ field, reference, target }) =>
    (names[field] ?? field) + ' ' + format(reference) + ' → ' + format(target)).join('，')
}

function detail(row, status, tests) {
  return {
    status, differences: fields(row), reference: row?.reference ?? null, target: row?.target ?? null,
    evidence: evidenceFor(tests),
  }
}

function explain(id, item, report, referenceChanged, targetChanged) {
  const { status, differences } = item
  if (status === 'PASS') {
    if (report.metadata?.platform === 'android' && [
      'node:tls.TLSSocket.prototype.getFinished', 'node:tls.TLSSocket.prototype.getPeerFinished',
    ].includes(id)) {
      return '结构一致。未握手返回 undefined，销毁后返回 null。握手完成后 Android 系统不公开 Finished，调用报告 ENOTSUP。'
    }
    if (referenceChanged && !targetChanged) return '参考结构已变化，目标结构未变。本次字段一致。'
    return referenceChanged ? '两端结构均有变化，本次字段一致。' : '本次采集的结构字段一致。'
  }
  if (status === 'REMOVED') return '本次原生公开清单没有该路径，不计入已对齐。'
  if (status === 'UNTESTED') return '探测结果不足，可能为未加载、父级访问器未展开或探测异常。'
  const row = report.apis[id]
  const boundary = report.metadata?.platform === 'android' ? androidBoundary(id, row) : undefined
  if (status === 'MISSING') {
    if (boundary) return boundary
    if (get(report.modules, row.module)?.status === 'MISSING') return '目标端无法加载所属模块，未取得该路径。'
    return '目标公开清单未发现此路径，尚未核实实现原因。'
  }
  const prefix = status === 'PLATFORM_LIMITED' ? '平台常量差异。' : ''
  return prefix + (boundary ?? '') + (describe(differences) || label(status))
}

function absentStatus(report, module) {
  const errors = report.probeErrors?.reference ?? []
  if (errors.some(error => error.id === module) || get(report.modules, module)?.reference?.available === null) {
    return 'UNTESTED'
  }
  return 'REMOVED'
}

// 使用上一份完整清单作为固定追踪集合。新出现的缺口单列，不允许其冲抵原有缺口的变化。
export function compareGaps(baseline, report) {
  const previous = indexEvidence([...(baseline?.tests ?? []), ...(baseline?.structureEvidence ?? [])])
  const current = indexEvidence([...report.tests, ...(report.structureEvidence ?? [])])
  const rows = []
  const newGaps = []
  function compare(id, before, after) {
    const module = after?.module ?? before?.module
    const from = baseline ? before?.status ?? 'NEW' : null
    const to = after?.status ?? absentStatus(report, module)
    const referenceChanged = before && after ? !isDeepStrictEqual(before.reference, after.reference) : null
    const targetChanged = before && after ? !isDeepStrictEqual(before.target, after.target) : null
    const result = detail(after, to, current.get(id))
    return {
      id, module, from, to, referenceChanged, targetChanged,
      before: before ? detail(before, from, previous.get(id)) : null,
      after: result, reason: explain(id, result, report, referenceChanged, targetChanged),
    }
  }
  for (const [id, item] of Object.entries(baseline?.apis ?? {})) {
    if (tracked.has(item.status)) rows.push(compare(id, item, get(report.apis, id)))
  }
  for (const [id, item] of Object.entries(report.apis)) {
    if (!tracked.has(item.status)) continue
    const old = get(baseline?.apis, id)
    if (!baseline) rows.push(compare(id, undefined, item))
    else if (!tracked.has(old?.status)) newGaps.push(compare(id, old, item))
  }
  const transitions = baseline ? Object.fromEntries([...tracked].map(status => {
    const group = rows.filter(row => row.from === status)
    return [status, { total: group.length, to: tally(group) }]
  })) : null
  const remaining = count(rows, row => tracked.has(row.to))
  return {
    schemaVersion: 1, baseline: version(baseline), metadata: version(report), structureSummary: report.structureSummary,
    summary: {
      tracked: rows.length, transitions, outcomes: tally(rows), remaining,
      newGaps: newGaps.length, current: remaining + newGaps.length,
      withBehaviorSamples: count(rows, row => row.after.evidence.behavior > 0),
      withStructureSamples: count(rows, row => row.after.evidence.structure > 0),
      behaviorBreakdown: behaviorBreakdown(rows),
      verifiedPathsByType: sampleCounts(rows),
    },
    rows, newGaps,
  }
}

// Markdown 表格不直接拼接 HTML、链接和换行，保留包含符号键的完整路径。
function text(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;').replaceAll('`', '&#96;').replaceAll('[', '&#91;').replaceAll(']', '&#93;')
    .replaceAll('*', '&#42;').replaceAll('_', '&#95;').replace(/[\r\n]+/g, ' ')
}

function versionLine(version) {
  return [version.referenceVersion && 'Node.js ' + version.referenceVersion, version.platform, version.targetVersion,
    version.sdk && 'API ' + version.sdk, version.arch, version.generatedAt, version.tests + ' 个用例'].filter(Boolean).map(text).join(' · ')
}

export function evidenceText(evidence) {
  return evidence.cases.map(entry => {
    const type = entry.type ? (get(checks, entry.type) ?? entry.type) + (entry.verified ? '已核验' : '未核验') : '仅关联'
    const source = entry.measurement ? ' · ' + entry.measurement.node + ' / ' + entry.measurement.android : ''
    const scope = [entry.mode, entry.branch, ...(entry.flags ?? [])].filter(Boolean)
    return [type, entry.id, entry.status, ...scope].join(' · ') + source
  })
}

function shapeText(item) {
  if (!item) return '—'
  const shape = describe(item.differences)
  if (shape) return shape
  if (item.status === 'MISSING') {
    const type = item.reference?.kind
    const arity = item.reference?.arity
    return type ? type + (arity == null ? '' : ' (' + arity + ')') + ' → 缺失' : '缺失'
  }
  return label(item.status)
}

export function gapsMarkdown({ baseline, metadata, summary, rows, newGaps, structureSummary }) {
  const lines = [
    '# Node.js API 结构缺口追踪', '',
    '[交互报告](dashboard.html) · [逐项数据](api-gaps.json) · [完整结果](compatibility.json) · [回归详情](regression.json)', '',
    ...(structureSummary ? ['[结构操作证据](structure-evidence.json) 中 ' + structureSummary.matched + ' / ' +
      structureSummary.total + ' 个路径的操作结果一致，单独统计，不进入行为分母。', ''] : []),
    ...(baseline ? ['基线为 ' + versionLine(baseline) + '。', ''] : []),
    '本次为 ' + versionLine(metadata) + '。', '',
  ]
  if (baseline) {
    lines.push(
      '按基线的 ' + summary.tracked + ' 个缺失或部分匹配路径逐项比较。其中 ' + summary.remaining +
        ' 项仍缺失或部分匹配，另有 ' + summary.newGaps + ' 项新进入这两类。本次共 ' + summary.current + ' 项。', '',
      '| 基线 | 追踪数 | 本次结构一致 | 缺失 | 部分匹配 | 平台受限 | 未测 | 退出原生清单 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    )
    for (const [status, { total, to }] of Object.entries(summary.transitions)) {
      const counts = ['PASS', 'MISSING', 'PARTIAL', 'PLATFORM_LIMITED', 'UNTESTED', 'REMOVED'].map(key => to[key] ?? 0)
      lines.push('| ' + [label(status), total, ...counts].join(' | ') + ' |')
    }
    lines.push('', '基线之外新进入缺口的路径单列。参考端已移除、未测或变为平台受限的路径均不计为结构一致。')
  } else {
    lines.push('未提供 --baseline，仅列本次缺口。缺失 ' + (summary.outcomes.MISSING ?? 0) + ' 项，部分匹配 ' +
      (summary.outcomes.PARTIAL ?? 0) + ' 项。')
  }
  const types = Object.entries(summary.verifiedPathsByType).map(([type, count]) => text(get(checks, type) ?? type) + ' ' + count)
  const coverage = summary.behaviorBreakdown
  lines.push('',
    '差异值按“原生 → 目标”排列。结构一致仅表示本次采集的字段一致。', '',
    '追踪集合中，' + summary.withBehaviorSamples + ' 条路径有双端通过的显式行为样本，' +
      summary.withStructureSamples + ' 条有原型、签名或描述符样本。两类可以重叠。', '',
    '按路径只计一次。直接调用、事件或取值 ' + coverage.direct + ' 条，仅错误分支 ' + coverage.errorOnly +
      ' 条，仅警告 ' + coverage.warningOnly + ' 条，仅借用其他接收者调用 ' + coverage.borrowedOnly + ' 条，仅错误与借用两类 ' + coverage.errorAndBorrowed +
      ' 条，尚无通过的行为样本 ' + coverage.none + ' 条。各样本的执行模式见证据列。', '',
    ...(types.length ? ['按核验类型分别对路径去重，' + types.join('、') + '。', ''] : []),
    '“仅关联”表示用例引用或登记了该路径，不能证明发生调用。显式核验只覆盖该样本，错误分支不代表正常调用成功。完整的前后字段和两端用例状态见逐项数据。', '',
  )
  function table(title, entries) {
    if (!entries.length) return
    lines.push('## ' + title + '（' + entries.length + '）', '')
    const groups = Object.groupBy(entries, row => row.module)
    for (const module of Object.keys(groups).sort()) {
      lines.push('### ' + text(module) + '（' + groups[module].length + '）', '',
        baseline ? '| API | 基线 → 本次 | 基线差异 | 本次差异或说明 | 本次证据 |' : '| API | 本次状态 | 差异或说明 | 本次证据 |',
        baseline ? '| --- | --- | --- | --- | --- |' : '| --- | --- | --- | --- |')
      for (const item of groups[module]) {
        const record = baseline ? [label(item.from) + ' → ' + label(item.to), shapeText(item.before)] : [label(item.to)]
        const name = /[`|<>\r\n]/.test(item.id) ? text(item.id) : '`' + item.id + '`'
        const samples = evidenceText(item.after.evidence)
        const evidence = samples.length ? samples.map(text).join('<br>') : '未关联'
        lines.push('| ' + name + ' | ' + [...record, item.reason].map(text).join(' | ') + ' | ' + evidence + ' |')
      }
      lines.push('')
    }
  }
  if (baseline) {
    table('仍缺失或部分匹配', rows.filter(row => tracked.has(row.to)))
    table('其他待核对路径', rows.filter(row => !tracked.has(row.to) && row.to !== 'PASS'))
    table('新进入缺口的路径', newGaps)
    table('本次结构一致', rows.filter(row => row.to === 'PASS'))
  } else table('本次缺口', rows)
  return lines.join('\n')
}
