const outcomes = {
  direct: '有正向操作', value: '仅取值或身份', restricted: '错误或警告分支',
  boundary: '仅能力边界', borrowed: '仅借用', pending: '暂无通过的操作证据',
}

function outcome(classification, boundaries) {
  switch (classification) {
    case 'direct':
    case 'value':
      return classification
    case 'warningOnly':
    case 'errorOnly':
    case 'errorWithValue':
      return 'restricted'
    case 'borrowedOnly':
    case 'borrowedWithValue':
    case 'errorAndBorrowed':
      return 'borrowed'
    default:
      return boundaries.some(item => item.observed && !item.scenario) ? 'boundary' : 'pending'
  }
}

function verdict(row) {
  if (row.classification === 'errorWithValue') return '预期错误及取值或身份'
  if (row.classification === 'warningOnly') return '警告行为'
  if (row.classification === 'errorOnly') return '预期错误'
  return outcomes[row.outcome]
}

// 启动参数、授权与数据归属按同一份实测样本组合，不能由其他模式的失败或通过记录推断。
export function sampleCondition(sample, modes = {}) {
  if (!sample.verified && !sample.observed) return
  const details = []
  const { mode = 'default', flags, measurement } = sample
  if (mode !== 'default' && Object.hasOwn(modes, mode)) details.push(modes[mode])
  if (flags?.length) details.push('启动参数 ' + flags.join(' '))
  if (measurement?.node) details.push('Node.js 数据来源为 ' + measurement.node)
  if (measurement?.android) details.push('Android 数据来源为 ' + measurement.android)
  if (measurement?.unit) details.push('单位为 ' + measurement.unit)
  if (!details.length && mode === 'default') return
  const kind = {
    error: '预期错误', warning: '警告', borrowed: '借用', boundary: '边界观察', value: '取值或身份',
  }[sample.type] ?? '正向'
  return kind + '样本（' + mode + '）' + details.join('，')
}

function explain(api, decision, current, context, boundaries, modes) {
  const notes = new Set()
  if (api.status === 'PLATFORM_LIMITED' && api.differences?.includes('constant')) {
    notes.add('平台编号不同。相同平台内的别名检查不表示数值跨平台一致。')
  }
  if (context?.condition) notes.add(context.condition)
  // 关联场景可以揭示已通过入口的其他限制。即使不在历史缺口或附表内，也保留双端观察到的事实。
  for (const item of boundaries) {
    if (item.observed && item.reason && !context?.condition?.includes(item.reason)) notes.add(item.reason)
  }
  // 只有对应分支通过时才标注条件。错误或平台观察的模式不能作为正向操作的授权证据。
  for (const sample of [...current, ...boundaries]) {
    const condition = sampleCondition(sample, modes)
    if (condition && !context?.notes?.includes(condition)) notes.add(condition + '。')
  }
  if (decision === 'pending') notes.add('本次没有通过的显式操作或独立边界观察。静态关联不能替代实际执行。')
  if (decision === 'borrowed') notes.add('仅借用其他接收者，未用该类型的真实对象直接验证。')
  return [...notes]
}

function summarize(rows) {
  const counts = { total: rows.length, ...Object.fromEntries(Object.keys(outcomes).map(key => [key, 0])) }
  for (const row of rows) counts[row.outcome]++
  return counts
}

// 结构、实测行为和启动条件是三个不同维度。只按参考端本次列出的路径计数，不合并同名别名。
export function reviewPaths({ report, audit, now, observations, regression }) {
  const context = new Map([...audit.rows, ...audit.scoped, ...audit.manual ?? []].map(row => [row.id, row]))
  const rows = Object.entries(report.apis).map(([id, api]) => {
    const { status, classification } = audit.inventory[id]
    const tests = now.get(id) ?? []
    const boundaries = observations.get(id) ?? []
    const decision = outcome(classification, boundaries)
    const reference = api.reference
    const target = api.target
    const observed = [...tests.filter(test => test.verified), ...boundaries.filter(test => test.observed)]
    return {
      id, module: api.module, kind: reference?.kind, status, classification, outcome: decision,
      ...(regression ? { previous: regression.get(id) ?? { status: 'NOT_LISTED', classification: 'absent' } } : {}),
      ...(reference?.prototypeDepth ? { inheritedDepth: reference.prototypeDepth } : {}),
      ...(Object.hasOwn(reference ?? {}, 'constant') ? {
        constant: { reference: reference.constant, target: target?.constant ?? null },
      } : {}),
      differences: api.differences ?? [],
      modes: [...new Set(observed.map(sample => sample.mode))],
      notes: explain(api, decision, tests, context.get(id), boundaries, audit.modes),
      tests, boundaries,
    }
  }).sort((a, b) => a.module.localeCompare(b.module, 'en') || a.id.localeCompare(b.id, 'en'))
  const summary = summarize(rows)
  if (regression) {
    const positive = row => row.classification === 'direct'
    summary.gainedDirect = rows.filter(row => positive(row) && !positive(row.previous)).length
    summary.lostDirect = rows.filter(row => !positive(row) && positive(row.previous)).length
    summary.retired = [...regression.keys()].filter(id => !Object.hasOwn(report.apis, id)).length
  }
  const groups = Object.entries(Object.groupBy(rows, row => row.module))
  return {
    schemaVersion: 1, metadata: audit.metadata, baseline: audit.baseline, summary, modes: audit.modes,
    modules: Object.fromEntries(groups.map(([name, items]) => [name, summarize(items)])),
    rows,
  }
}

function evidence(samples) {
  return samples.map(item => [
    item.id, item.branch, item.mode, ...item.flags ?? [], item.type, item.status,
    item.verified ? '双端已核对' : item.observed ? '已观察' : '未核实',
  ].filter(Boolean).join(' · ')).join(' | ')
}

// CSV 与 JSON 逐行对应。保留原生和目标的常量值，编号 0 不视为缺失。
export function reviewCsv(review) {
  const fields = ['模块', 'API', '原生类型', '结构', '上次证据', '本次证据', '结论',
    '参考常量', '目标常量', '模式', '条件与差异', '操作记录', '边界观察']
  const lines = [fields]
  for (const row of review.rows) {
    lines.push([
      row.module, row.id, row.kind, row.status, row.previous?.classification,
      row.classification, verdict(row), row.constant?.reference, row.constant?.target,
      row.modes.join(' / '), row.notes.join(' '), evidence(row.tests), evidence(row.boundaries),
    ])
  }
  function quote(value) {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ')
    const safe = typeof value === 'string' && /^[\s]*[=+\-@]/.test(text) ? "'" + text : text
    return '"' + safe.replaceAll('"', '""') + '"'
  }
  return '\uFEFF' + lines.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n'
}

export function reviewMarkdown(review, text) {
  const { summary, modules, rows } = review
  const lines = [
    '# Node.js 公开路径逐项复核', '',
    '[交互筛选](api-review.html) · [逐项表格](api-review.csv) · [结构化记录](api-review.json) · [实际错误样本](error-branches.md) · [原始对照](compatibility.json)', '',
    '按参考端列出的 ' + summary.total + ' 个路径分别核对。主模块和子模块别名、不同构造器继承的同名方法都单独计数。', '',
    ...(review.metadata.selection?.length ? ['本次仅统计所选的 ' + review.metadata.tests + ' 个用例，待验证仅表示本次子集没有通过证据。', ''] : []),
    '正向操作须有双端通过的实际调用、构造、事件或访问器读写。仅取值、身份、预期错误、警告和平台观察分别列出。单个样本通过只说明对应分支和启动条件成立。', '',
    ...(review.baseline ? ['与 ' + review.baseline.tests + ' 项回归基线相比，新增正向路径 ' + summary.gainedDirect +
      ' 条，失去正向证据 ' + summary.lostDirect + ' 条，退出参考清单 ' + summary.retired + ' 条。', ''] : []),
    '| 模块 | 合计 | ' + Object.values(outcomes).join(' | ') + ' |',
    '| --- | ---: | ' + Object.keys(outcomes).map(() => '---:').join(' | ') + ' |',
  ]
  for (const [name, info] of [...Object.entries(modules), ['全部', summary]]) {
    lines.push('| ' + [text(name), info.total, ...Object.keys(outcomes).map(key => info[key])].join(' | ') + ' |')
  }
  lines.push('', '## 限制、边界和待验证路径', '',
    '已有正向操作或取值证据的路径，如果其他场景观察到平台差异也会列出。', '',
    '| API | 结构 | 证据 | 条件或原因 |', '| --- | --- | --- | --- |')
  for (const row of rows) {
    if (['direct', 'value'].includes(row.outcome) &&
        !row.boundaries.some(item => item.observed && item.status === 'PLATFORM_LIMITED')) continue
    lines.push('| ' + [row.id, row.status, verdict(row), row.notes.join(' ')].map(text).join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}
