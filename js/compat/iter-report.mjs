import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { iterExports } from './iter-modules.mjs'
import { streamIteratorEnabled, streamIteratorFlag } from './protocol.mjs'

const stream = 'stream/iter'
const codecs = 'zlib/iter'
const disabled = 'behavior/iter-modules-disabled'
const orders = new Map([
  ['behavior/iter-modules-stream-first', [stream, codecs]],
  ['behavior/iter-modules-zlib-first', [codecs, stream]],
])

// 复用导出断言所用清单。Stream 下同名路径仅记录别名关系，三个工厂各有独立接收者。
function catalog() {
  const result = new Map()
  for (const name of [stream, codecs]) {
    const module = 'node:' + name
    const { names, entries, namespaces, protocols } = iterExports(name)
    const kindOf = key => protocols.includes(key) ? 'symbol' :
      key === 'Stream' || Object.hasOwn(namespaces, key) ? 'namespace' : 'function'
    for (const key of names) {
      const id = module + '.' + key
      result.set(id, { id, module, group: 'export', kind: kindOf(key) })
    }
    for (const key of entries) {
      const id = module + '.Stream.' + key
      result.set(id, { id, module, group: 'alias', kind: kindOf(key), aliasOf: module + '.' + key })
    }
    for (const [owner, key] of Object.entries(namespaces)) {
      const id = module + '.' + owner + '.' + key
      result.set(id, { id, module, group: 'factory', kind: 'function', owner: module + '.' + owner })
    }
  }
  return result
}

function sample(test, type) {
  const reference = test.reference?.status?.toUpperCase()
  const target = test.target?.status?.toUpperCase()
  const enabled = streamIteratorEnabled(test)
  const verified = test.status === 'PASS' && reference === 'PASS' && target === 'PASS' &&
    (type === 'disabled' ? !enabled : enabled)
  return {
    id: test.id, mode: test.mode ?? 'default', type, flags: test.flags ?? [], status: test.status,
    reference, target, verified, ...(test.reason ? { reason: test.reason } : {}),
  }
}

function structureSample(test, order) {
  const result = sample(test, 'structure')
  const loaded = order.map(name => [name, iterExports(name).names.length])
  const expected = JSON.stringify(loaded)
  // 只有两个模块的逐项断言均完成且实际返回了对应加载顺序时，才能确认该轮结构。
  result.verified &&= Object.values(test.iterVerificationTypes ?? {}).includes('structure') &&
    test.reference.value === expected && test.target.value === expected
  return { ...result, loaded }
}

function conclusion(checks) {
  for (const type of ['call', 'value', 'error']) {
    if (checks.some(check => check.verified && check.type === type)) return type
  }
  if (checks.some(check => check.status === 'PLATFORM_LIMITED')) return 'limited'
  return checks.some(check => !['UNTESTED', 'SKIP', 'UNSUPPORTED'].includes(check.status)) ? 'unverified' : 'untested'
}

function counts(rows) {
  const count = outcome => rows.filter(row => row.operation === outcome).length
  return {
    total: rows.length, structure: rows.filter(row => row.structureSources.length).length,
    calls: count('call'), values: count('value'), errors: count('error'),
    limited: count('limited'), unverified: count('unverified'), untested: count('untested'),
  }
}

// 仅消费主报告现有的逐条结果，不运行探测，也不从脚本正文、关联路径或默认清单推断通过。
export function iterReport(report) {
  const paths = catalog()
  const index = new Map()
  const structure = []
  let defaultMode = null
  for (const test of report.tests) {
    if (test.id === disabled) defaultMode = sample(test, 'disabled')
    const order = orders.get(test.id)
    const check = order ? structureSample(test, order) : null
    if (check) structure.push(check)
    for (const [path, type] of Object.entries(test.iterVerificationTypes ?? {})) {
      const entry = paths.get(path)
      if (!entry || type === 'structure' && !check || type === 'call' && entry.kind !== 'function' ||
          !['structure', 'call', 'value', 'error'].includes(type)) {
        throw Error('无效的实验流证据 ' + test.id + ' ' + path + ' ' + type)
      }
      if (!index.has(path)) index.set(path, { sources: [], tests: [] })
      const linked = index.get(path)
      if (type === 'structure') {
        if (check.verified) linked.sources.push(check.id)
      } else linked.tests.push(sample(test, type))
    }
  }
  const rows = [...paths.values()].map(entry => {
    const { sources = [], tests = [] } = index.get(entry.id) ?? {}
    return {
      ...entry, structureSources: sources, operation: conclusion(tests), tests,
    }
  })
  const groups = {}
  for (const group of ['export', 'alias', 'factory']) groups[group] = counts(rows.filter(row => row.group === group))
  const modules = {}
  for (const name of [stream, codecs]) {
    const id = 'node:' + name
    modules[id] = counts(rows.filter(row => row.group === 'export' && row.module === id))
  }
  return {
    schemaVersion: 1, metadata: report.metadata, requiredFlag: streamIteratorFlag,
    filtered: Boolean(report.metadata?.selection?.length), defaultMode, structure,
    summary: counts(rows), groups, modules, rows,
  }
}

const operations = {
  call: '已调用', value: '仅取值', error: '仅错误', limited: '平台限制', unverified: '未通过核验', untested: '未测',
}
const groups = { export: '导出', alias: '别名', factory: '工厂' }
const escape = value => String(value).replace(/[&<>`|\r\n]/g, c => '&#' + c.charCodeAt(0) + ';')

export function iterMarkdown(data) {
  const { summary, metadata, defaultMode } = data
  const lines = [
    '# 实验流模块复核', '',
    '[完整记录](iter-report.json) · [用例对照](compatibility.json)', '',
    '启用条件为 `' + data.requiredFlag + '`。独立统计实验模块，不计入默认公开路径。结构一致只表示逐项导出断言通过，别名和工厂不继承其他入口的调用结果。', '',
  ]
  if (data.filtered) lines.push('本次为筛选运行，不代表全量结果。筛选条件为 ' + metadata.selection.map(escape).join('、') + '。', '')
  lines.push('结构已核对 ' + summary.structure + ' / ' + summary.total + '，正向调用 ' + summary.calls +
    '，仅取值 ' + summary.values + '，仅错误 ' + summary.errors + '，受限 ' + summary.limited +
    '，未通过核验 ' + summary.unverified + '，未测 ' + summary.untested + '。', '',
    '## 模块加载', '',
    '默认未启用时的拒绝核对 ' + (defaultMode?.verified ? '通过' : defaultMode?.status ?? '未测') + '（' + disabled + '）。', '')
  for (const [id, order] of orders) {
    const item = data.structure.find(row => row.id === id)
    lines.push('- ' + order.join(' → ') + ' · ' + id + ' · ' + (item?.verified ? '通过' : item ? '未核实（' + escape(item.status) + '）' : '未测'))
  }
  lines.push('', '## 逐项操作', '',
    '| 路径 | 类别 | 结构来源 | 操作证据 | 用例与对照结果 |',
    '| --- | --- | --- | --- | --- |')
  for (const row of data.rows) {
    const type = groups[row.group] + (row.aliasOf ? ' → ' + row.aliasOf : row.owner ? ' · ' + row.owner : '')
    const sources = row.structureSources.map(id => id.replace('behavior/iter-modules-', '')).join('、')
    const samples = row.tests.map(item => [item.id, item.type, item.status, item.verified ? '' : '未核实', item.reason]
      .filter(Boolean).join(' · ')).join('；')
    lines.push('| ' + [row.id, type, sources || '未核实', operations[row.operation], samples || '—'].map(escape).join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}

export async function writeIterReport(directory, report) {
  const data = iterReport(report)
  await Promise.all([
    writeFile(join(directory, 'iter-report.json'), JSON.stringify(data, null, 2) + '\n'),
    writeFile(join(directory, 'iter-report.md'), iterMarkdown(data)),
  ])
  return data
}
