const labels = {
  sameMode: '同模式有正向操作',
  otherModes: '仅其他模式有正向操作',
  errorWithValue: '错误及值或身份',
  errorOnly: '仅错误',
  missing: '本次清单缺失',
  unverified: '错误样本未核实',
}

function key(row) {
  return JSON.stringify([row.id, row.mode, row.branch ?? null])
}

// 正向操作的范围仅限同一公开路径。明确标记的分支不借用其他分支的通过记录。
function classify(report, index, actions) {
  const rows = []
  for (const [id, tests] of index) {
    const groups = new Map()
    for (const test of tests) {
      if (test.type !== 'error') continue
      const row = { id, mode: test.mode, branch: test.branch }
      const identity = key(row)
      if (!groups.has(identity)) groups.set(identity, { ...row, errors: [] })
      groups.get(identity).errors.push(test)
    }
    for (const row of groups.values()) {
      const eligible = tests.filter(test => test.verified && test.type !== 'error' &&
        (!row.branch || row.branch === test.branch))
      const operations = eligible.filter(test => actions.has(test.type))
      const sameMode = operations.filter(test => test.mode === row.mode)
      const otherModes = operations.filter(test => test.mode !== row.mode)
      const values = eligible.filter(test => test.type === 'value')
      const borrowed = eligible.filter(test => test.type === 'borrowed')
      const rejected = tests.filter(test => !test.verified && test.type !== 'error')
      const status = report.apis[id]?.status ?? 'NOT_LISTED'
      let classification = 'errorOnly'
      if (!row.errors.some(test => test.verified)) classification = 'unverified'
      else if (sameMode.length) classification = 'sameMode'
      else if (otherModes.length) classification = 'otherModes'
      else if (status === 'MISSING' || status === 'NOT_LISTED') classification = 'missing'
      else if (values.length) classification = 'errorWithValue'
      const flaggedOnly = classification === 'sameMode' && sameMode.every(test => test.flags?.length)
      rows.push({ ...row, status, classification, flaggedOnly, sameMode, otherModes, values, borrowed, rejected })
    }
  }
  return rows.sort((a, b) => key(a).localeCompare(key(b), 'en'))
}

function counts(rows) {
  const classifications = Object.fromEntries(Object.keys(labels).map(label => [label, 0]))
  const ids = new Set()
  let samples = 0
  let verified = 0
  for (const row of rows) {
    ids.add(row.id)
    classifications[row.classification]++
    samples += row.errors.length
    verified += row.errors.filter(test => test.verified).length
  }
  const flaggedOnly = rows.filter(row => row.flaggedOnly).length
  return { paths: ids.size, groups: rows.length, samples, verified, classifications, flaggedOnly }
}

// 复用审计索引。历史样本和平台拒绝另列，不扩充本次错误样本分母，也不改变审计的路径分类。
export function errorBranches({ report, audit, auditBaseline, before, now }, actions) {
  const rows = classify(report, now, actions)
  const previous = auditBaseline ? classify(auditBaseline, before, actions) : []
  const conditions = new Map([...audit.rows, ...audit.scoped, ...audit.manual ?? []]
    .filter(row => row.condition).map(row => [row.id, row.condition]))
  for (const row of rows) {
    if (row.classification !== 'unverified' && conditions.has(row.id)) row.condition = conditions.get(row.id)
  }
  const warnings = audit.rows.filter(row => row.current.classification === 'warningOnly').map(row => ({
    id: row.id, condition: row.condition, samples: row.current.tests.filter(test => test.type === 'warning' && test.verified),
  }))
  const platformRejections = audit.rows.filter(row => row.legacy).map(row => ({
    id: row.id, legacy: row.legacy, condition: row.condition,
    samples: row.boundaries.filter(item => !item.scenario),
  }))
  const observed = platformRejections.filter(row => row.samples.some(test => test.observed)).length
  const currentKeys = new Set(rows.map(key))
  const baselineOnly = previous.filter(row => !currentKeys.has(key(row)))
  return {
    schemaVersion: 1, metadata: audit.metadata, baseline: audit.baseline, auditBaseline: audit.auditBaseline,
    gapBaseline: audit.gapBaseline, modes: audit.modes,
    summary: {
      scanned: audit.summary.scanned, gapBaseline: audit.summary.gapBaseline, reviewed: audit.summary.reviewed,
      current: counts(rows), previous: auditBaseline ? counts(previous) : null, baselineOnly: baselineOnly.length,
      platformRejections: platformRejections.length, observedRejections: observed,
    },
    rows, previous, baselineOnly, platformRejections, warnings,
  }
}

export function renderErrorBranches(data, auditText, sampleMode) {
  function samples(entries) {
    return entries.map(test => {
      const scope = [test.id, sampleMode(test), test.type, test.branch].filter(Boolean).join(' · ')
      const outcome = [test.status, test.reference ?? '—', test.target ?? '—'].join('/')
      return auditText(scope + ' · ' + outcome)
    }).join('<br>') || '—'
  }
  const { summary, rows, baselineOnly, platformRejections } = data
  const { current, previous } = summary
  const lines = [
    '# Node.js 错误样本与正向操作对照', '',
    '[逐项数据](error-branches.json) · [API 审计](api-audit.md) · [双端结果](compatibility.json)', '',
    '本次扫描 ' + summary.scanned + ' 条公开路径，缺口基线有 ' + summary.gapBaseline +
      ' 条，审计复核范围共 ' + summary.reviewed + ' 条。下表单独统计明确登记为 error 的样本。', '',
    '本次 ' + current.paths + ' 条路径，共 ' + current.groups + ' 组。' +
      current.samples + ' 条错误样本记录中有 ' + current.verified + ' 条通过双端核验。' +
      (previous ? '审计基线为 ' + previous.paths + ' 条路径、' + previous.groups + ' 组。' : '未提供历史审计样本。'), '',
    '按 API、运行模式及显式分支分组。只有对照结果、原生端与目标端均为 PASS 的实际调用、构造、事件或属性读写才计入正向操作。相同模式不保证参数或调用条件相同。值、借用和平台拒绝均不证明功能成功。', '',
    '有 ' + current.flaggedOnly + ' 组的同模式正向样本全部记录了启动参数。统计仅依据报告明示的参数，历史报告缺少参数记录不证明未开启时可用。', '',
    '| 分类 | 本次组数 | 基线组数 |', '| --- | ---: | ---: |',
    ...Object.entries(labels).map(([name, label]) => '| ' + label + ' | ' + current.classifications[name] +
      ' | ' + (previous?.classifications[name] ?? '—') + ' |'),
    '', '## 本次逐项对照', '',
    '样本末尾按对照结果、原生端、目标端的顺序列出状态。未核实样本仅用于追踪。', '',
    ...(rows.some(row => row.errors.some(item => item.id === 'behavior/parity-inspector-events')) ? [
      'Inspector 的 Network 与 DOMStorage 为域对象。parity-inspector-events 核对 loadingFinished 与 domStorageItemsCleared 的参数错误，正向事件样本只说明对应事件已观察到。', '',
    ] : []),
    '| API | 模式与分支 | 结构 | 结论 | 错误样本 | 同模式正向 | 其他模式正向 | 值或借用 | 其他未核实样本 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const row of rows) {
    const scope = [row.mode, row.branch].filter(Boolean).join(' · ')
    const result = labels[row.classification] + (row.flaggedOnly ? '（仅有带启动参数的证据）' : '')
    lines.push('| ' + [auditText(row.id), auditText(scope), auditText(row.status), result,
      samples(row.errors), samples(row.sameMode), samples(row.otherModes), samples([...row.values, ...row.borrowed]),
      samples(row.rejected)].join(' | ') + ' |')
  }
  const limited = rows.filter(row => !row.sameMode.length && !row.otherModes.length)
  if (limited.length) {
    lines.push('', '## 没有正向调用证据的错误分支', '',
      '有些入口按设计抛错。通过工厂取得对象能验证实例身份，但不能证明构造器允许直接调用。', '',
      '| API | 模式 | 条件或原因 |', '| --- | --- | --- |')
    for (const row of limited) {
      lines.push('| ' + [row.id, row.mode, row.condition ?? '当前样本不足以证明正常操作。'].map(auditText).join(' | ') + ' |')
    }
  }
  if (data.warnings?.length) {
    lines.push('', '## 单独核对的警告行为', '', '警告不计入上方错误样本或正向调用。', '',
      '| API | 已核实样本 | 条件或原因 |', '| --- | --- | --- |')
    for (const row of data.warnings) {
      lines.push('| ' + auditText(row.id) + ' | ' + samples(row.samples) + ' | ' + auditText(row.condition) + ' |')
    }
  }
  const modes = new Set(rows.flatMap(row => [row.mode, ...row.otherModes.map(test => test.mode)]))
  if (modes.size) {
    lines.push('', '## 运行模式', '')
    for (const mode of [...modes].sort()) {
      lines.push('- ' + auditText(mode) + ' · ' + auditText(data.modes[mode] ?? '参见测试配置'))
    }
  }
  lines.push('', '## 本次未按原分组登记的基线样本', '',
    '路径、模式或分支名称发生改变时保留原记录。细分子方法也会形成不同的组，不能由此推断旧测试已删除或功能已对齐。', '',
    '| API | 基线错误样本 |', '| --- | --- |')
  for (const row of baselineOnly) lines.push('| ' + auditText(row.id) + ' | ' + samples(row.errors) + ' |')
  lines.push('', '## 平台拒绝', '',
    '历史拒绝入口 ' + platformRejections.length + ' 条，观察到拒绝行为 ' + summary.observedRejections + ' 条。仅记录平台边界，不并入正向操作。', '',
    '| API | 结果 | 样本 | 条件 |', '| --- | --- | --- | --- |')
  for (const row of platformRejections) {
    const status = row.samples.some(item => item.observed) ? '已观察' : '未核实'
    lines.push('| ' + auditText(row.id) + ' | ' + status + ' | ' + samples(row.samples) + ' | ' + auditText(row.condition) + ' |')
  }
  return lines.join('\n') + '\n'
}
