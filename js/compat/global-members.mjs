import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 与 global 根描述符在同一次求值中执行。仅 Buffer 的全局属性需要解出公开构造器，
// 其它访问器只记录读写属性，不求值，也不读取实例或展开对象内部的字段。
export function inspectGlobalMembers(names) {
  const roots = Object.create(null)
  const records = Object.create(null)
  const unavailable = []
  const stop = new Set([Object.prototype, Function.prototype, Uint8Array, Uint8Array.prototype, Error, Error.prototype])
  const ignored = new Set(['length', 'name', 'caller', 'arguments', 'prototype'])
  const symbols = new Map()
  for (const key of ['iterator', 'asyncIterator', 'toStringTag', 'species', 'dispose', 'asyncDispose', 'hasInstance', 'toPrimitive']) {
    if (typeof Symbol[key] === 'symbol') symbols.set(Symbol[key], '[Symbol.' + key + ']')
  }
  for (const key of ['nodejs.util.inspect.custom', 'nodejs.util.promisify.custom', 'nodejs.rejection']) {
    symbols.set(Symbol.for(key), '[Symbol.for("' + key + '")]')
  }
  function collect(target, prefix, prototype) {
    const seen = new Set()
    for (let depth = 0; target && !stop.has(target) && !seen.has(target); depth++) {
      seen.add(target)
      for (const key of Reflect.ownKeys(target)) {
        if (typeof key === 'string' && (key.startsWith('_') || key === 'constructor' || /^\d+$/.test(key) ||
            !prototype && ignored.has(key))) continue
        const suffix = typeof key === 'symbol' ? symbols.get(key) :
          /^[a-zA-Z$][\w$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']'
        if (!suffix || Object.hasOwn(records, prefix + suffix)) continue
        const descriptor = Object.getOwnPropertyDescriptor(target, key)
        if (!descriptor) continue
        const { value, enumerable, configurable } = descriptor
        const kind = Object.hasOwn(descriptor, 'value') ? typeof value : 'accessor'
        const member = { kind, depth, enumerable, configurable }
        if (kind === 'accessor') {
          member.get = typeof descriptor.get === 'function'
          member.set = typeof descriptor.set === 'function'
        } else member.writable = descriptor.writable
        if (kind === 'function') member.arity = Object.getOwnPropertyDescriptor(value, 'length')?.value
        if (['number', 'string', 'boolean'].includes(kind)) member.value = value
        records[prefix + suffix] = member
      }
      target = Object.getPrototypeOf(target)
    }
  }
  for (const name of names) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
      const Type = name === 'Buffer' ? globalThis.Buffer : descriptor?.value
      if (typeof Type !== 'function') continue
      const prototype = Object.getOwnPropertyDescriptor(Type, 'prototype')?.value
      roots[name] = !!prototype
      collect(Type, name, false)
      if (prototype) collect(prototype, name + '.prototype', true)
    } catch {
      // 单个构造器不可观察不影响原始全局路径。报告也不能把这类失败判为缺失。
      unavailable.push(name)
    }
  }
  return { roots, records, unavailable }
}

// 仅索引已有模块路径。按完整后缀匹配，保留同一成员的多个别名，不复制用例或行为结论。
function moduleIndex(apis) {
  const index = new Map()
  for (const [id, api] of Object.entries(apis)) {
    if (!api.module?.startsWith('node:') || !id.startsWith(api.module + '.')) continue
    const name = id.slice(api.module.length + 1)
    const key = api.module === 'node:crypto'
      ? name.replace(/^webcrypto\./, 'Crypto.prototype.').replace(/^subtle\./, 'SubtleCrypto.prototype.')
      : name
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(id)
  }
  for (const aliases of index.values()) aliases.sort()
  return index
}

const rootOf = key => key.split(/\.|\[/, 1)[0]
const fields = ['kind', 'depth', 'enumerable', 'configurable', 'writable', 'get', 'set', 'arity', 'value']

function totals(rows) {
  const count = status => rows.filter(row => row.status === status).length
  const own = rows.filter(row => row.reference.depth === 0).length
  const statics = rows.filter(row => row.scope === 'static').length
  const linked = rows.filter(row => row.modulePaths.length).length
  return {
    total: rows.length, own, inherited: rows.length - own, static: statics, prototype: rows.length - statics,
    linked, globalOnly: rows.length - linked,
    matched: count('PASS'), partial: count('PARTIAL'), missing: count('MISSING'), untested: count('UNTESTED'),
  }
}

const operations = new Set(['call', 'getter', 'setter', 'event', 'constructor', 'value', 'error'])
const member = /^global\.[^.\[\]]+(?:\.|\[).+/

// 全局入口仍属主清单。成员证据单列，避免把命名模块、同名原型或条件入口的调用计入全局。
export function validateGlobalVerification(test, records) {
  if (test.verifiedApis?.some(id => member.test(id))) {
    throw Error('全局成员证据应单独登记到 globalVerificationTypes ' + test.id)
  }
  const types = test.globalVerificationTypes
  if (types === undefined) return
  if (!types || typeof types !== 'object' || Array.isArray(types) || !Object.keys(types).length ||
      !Array.isArray(test.apis) || Object.entries(types).some(([id, operation]) =>
        !member.test(id) || !test.apis.includes(id) || !operations.has(operation) ||
        (records && !Object.hasOwn(records, id.slice('global.'.length))))) {
    throw Error('用例的 globalVerificationTypes 须按参考端全局成员完整路径和实际操作登记 ' + test.id)
  }
}

export function globalOperation(test, id) {
  if (!member.test(id) || !Array.isArray(test.apis) || !test.apis.includes(id) ||
      !Object.hasOwn(test.globalVerificationTypes ?? {}, id) ||
      test.category === 'structure' || test.category === 'boundary') return null
  const type = test.globalVerificationTypes[id]
  return operations.has(type) ? type : null
}

function evidenceIndex(tests) {
  const index = new Map()
  for (const test of tests) {
    for (const id of Object.keys(test.globalVerificationTypes ?? {})) {
      const operation = globalOperation(test, id)
      if (!operation) continue
      const reference = test.reference?.status ?? null
      const target = test.target?.status ?? null
      const verified = [test.status, reference, target].every(status => status?.toUpperCase() === 'PASS')
      if (!index.has(id)) index.set(id, [])
      index.get(id).push({
        id: test.id, mode: test.mode ?? 'default', flags: test.flags ?? [],
        status: test.status, reference, target, operation, verified,
      })
    }
  }
  return index
}

function outcome(evidence) {
  const passed = evidence.filter(item => item.verified).map(item => item.operation)
  if (passed.some(type => type !== 'error' && type !== 'value')) return 'operation'
  if (passed.includes('value')) return 'value'
  if (passed.includes('error')) return 'restricted'
  return evidence.length ? 'unverified' : 'untested'
}

const outcomes = {
  operation: '有操作断言', value: '仅取值', restricted: '仅拒绝', unverified: '未通过核验', untested: '无本次证据',
}

function operationSummary(rows) {
  const count = items => ({
    total: items.length,
    ...Object.fromEntries(Object.keys(outcomes).map(name => [
      name, items.filter(row => (row.outcome ?? 'untested') === name).length,
    ])),
  })
  return {
    globalOnly: count(rows.filter(row => !row.modulePaths.length)),
    linked: count(rows.filter(row => row.modulePaths.length)),
    all: count(rows),
  }
}

// 旧快照没有成员数据时保留未探测状态，不从命名模块、历史基线或另一端补写全局描述符。
export function compareGlobalMembers(reference, target, metadata = {}, tests = []) {
  const before = reference.globalMembers
  const after = target?.globalMembers
  const aliases = moduleIndex(reference.apis)
  const index = evidenceIndex(tests)
  const observed = !!before?.records && !!after?.records
  const groups = new Map(Object.keys(before?.roots ?? {}).sort().map(name => [name, []]))
  const rows = []
  for (const key of Object.keys(before?.records ?? {}).sort()) {
    const owner = rootOf(key)
    const expected = before.records[key]
    const actual = after?.records?.[key] ?? null
    const unknown = !observed || before.unavailable?.includes(owner) || after.unavailable?.includes(owner) ||
      !Object.hasOwn(after.roots ?? {}, owner) && target.apis?.['global.' + owner]?.kind === 'accessor'
    const differences = !unknown && actual ? fields.filter(name => expected[name] !== actual[name]) : []
    const status = unknown ? 'UNTESTED' : !actual ? 'MISSING' : differences.length ? 'PARTIAL' : 'PASS'
    const id = 'global.' + key
    const evidence = index.get(id) ?? []
    const row = {
      id, root: owner, scope: /^\.prototype[.\[]/.test(key.slice(owner.length)) ? 'prototype' : 'static',
      status, differences, reference: expected, target: actual, modulePaths: aliases.get(key) ?? [],
      outcome: outcome(evidence), evidence,
    }
    rows.push(row)
    groups.get(owner)?.push(row)
  }
  const extra = observed ? Object.keys(after.records).filter(key =>
    !Object.hasOwn(before.records, key) && !before.unavailable?.includes(rootOf(key)) &&
    !after.unavailable?.includes(rootOf(key))).sort().map(key => ({
      id: 'global.' + key, target: after.records[key], modulePaths: aliases.get(key) ?? [],
    })) : []
  return {
    schemaVersion: 1, metadata,
    probes: {
      reference: !!before?.records, target: !!after?.records,
      unavailable: { reference: before?.unavailable ?? [], target: after?.unavailable ?? [] },
    },
    summary: { roots: groups.size, ...totals(rows), extra: extra.length },
    filtered: !!metadata.selection?.length, operations: operationSummary(rows),
    roots: Object.fromEntries([...groups].map(([name, items]) => [name, totals(items)])),
    rows, extra,
  }
}

const labels = { PASS: '一致', MISSING: '缺失', PARTIAL: '有差异', UNTESTED: '未探测' }
function cell(value) {
  return String(value).replace(/[&<>`|\r\n]/g, c => '&#' + c.charCodeAt(0) + ';')
}

export function globalMembersMarkdown(report) {
  const { summary, probes, roots, rows, extra } = report
  const lines = [
    '# Node.js 全局函数与原型成员', '',
    '[成员记录](global-members.json) · [全局入口与模块路径](manifest/api.json)', '',
    '本表独立比较静态成员和原型成员，不计入原有公开路径总数。模块对应路径只用于查找，不代表对象身份相同或已执行相同行为。', '',
    '范围包括参考端公开的函数与 Buffer，继承链止于通用语言基类。仅收录公开名称、选定的标准 Symbol 和 Node.js 通用协议符号。', '',
    '参考端 ' + summary.roots + ' 个入口，' + summary.total + ' 个成员。静态 ' + summary.static +
      ' 个，原型 ' + summary.prototype + ' 个。已有模块对应路径 ' + summary.linked + ' 个，仅全局 ' + summary.globalOnly + ' 个。', '',
    '结构一致 ' + summary.matched + ' 个，有差异 ' + summary.partial + ' 个，缺失 ' + summary.missing +
      ' 个，未探测 ' + summary.untested + ' 个。另有 ' + summary.extra + ' 个目标端额外成员。', '',
  ]
  if (!probes.reference || !probes.target) lines.push('至少一端没有本次成员快照，相关路径不作缺失判定。', '')
  for (const [side, names] of Object.entries(probes.unavailable)) {
    if (names.length) lines.push((side === 'reference' ? '参考端' : '目标端') + '无法读取 ' + names.map(cell).join('、'), '')
  }
  if (report.filtered ?? report.metadata?.selection?.length) {
    lines.push('本次只运行筛选后的用例，未选路径仍列在结构表中，不推定其行为。', '')
  }
  const counts = report.operations ?? operationSummary(rows)
  lines.push('## 操作证据', '',
    '仅统计用例明确登记的完整路径，且参考端、目标端和对照结果均通过。每条路径按操作、取值、拒绝的优先顺序归入一项。各操作和未通过的用例单独列在明细中。', '',
    '| 范围 | 成员 | ' + Object.values(outcomes).join(' | ') + ' |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [name, label] of [['globalOnly', '仅全局'], ['linked', '有模块对应路径'], ['all', '全部']]) {
    lines.push('| ' + [label, counts[name].total, ...Object.keys(outcomes).map(key => counts[name][key])].join(' | ') + ' |')
  }
  lines.push('', '## 入口汇总', '',
    '| 入口 | 自有 | 继承 | 对应模块 | 仅全局 | 一致 | 有差异 | 缺失 | 未探测 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [name, counts] of Object.entries(roots)) {
    lines.push('| ' + [cell(name), counts.own, counts.inherited, counts.linked, counts.globalOnly,
      counts.matched, counts.partial, counts.missing, counts.untested].join(' | ') + ' |')
  }
  lines.push('', '## 逐项结构与证据', '',
    '| 完整路径 | 类别 | 参考类型与来源 | 结构 | 字段差异（参考 → 目标） | 现有模块路径 | 行为 | 操作、用例与结果 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |')
  const show = value => value === undefined ? '—' : JSON.stringify(value)
  for (const row of rows) {
    const changes = row.differences.map(field => field + ' ' + show(row.reference[field]) + ' → ' + show(row.target[field]))
    const origin = row.reference.depth ? '继承 ' + row.reference.depth + ' 层' : '自有'
    const samples = (row.evidence ?? []).map(item =>
      [item.operation, item.id, item.mode, ...item.flags, item.status, item.verified ? '已核验' : '未核验'].join(' '))
    lines.push('| ' + [row.id, row.scope === 'static' ? '静态' : '原型', row.reference.kind + ' · ' + origin,
      labels[row.status], changes.join('、') || '—', row.modulePaths.join('、') || '—',
      outcomes[row.outcome ?? 'untested'], samples.join('、') || '—'].map(cell).join(' | ') + ' |')
  }
  if (extra.length) {
    lines.push('', '## 目标端额外成员', '')
    for (const item of extra) lines.push('- ' + cell(item.id) + '（' + cell(item.target.kind) + '）')
  }
  return lines.join('\n') + '\n'
}

export async function writeGlobalMembers(directory, reference, target, metadata, tests = []) {
  const report = compareGlobalMembers(reference, target, metadata, tests)
  await Promise.all([
    writeFile(join(directory, 'global-members.json'), JSON.stringify(report, null, 2) + '\n'),
    writeFile(join(directory, 'global-members.md'), globalMembersMarkdown(report)),
  ])
  return report
}
