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

// 旧快照没有成员数据时保留未探测状态，不从命名模块、历史基线或另一端补写全局描述符。
export function compareGlobalMembers(reference, target, metadata = {}) {
  const before = reference.globalMembers
  const after = target?.globalMembers
  const aliases = moduleIndex(reference.apis)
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
    const row = {
      id: 'global.' + key, root: owner, scope: /^\.prototype[.\[]/.test(key.slice(owner.length)) ? 'prototype' : 'static',
      status, differences, reference: expected, target: actual, modulePaths: aliases.get(key) ?? [],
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
  lines.push('## 入口汇总', '',
    '| 入口 | 自有 | 继承 | 对应模块 | 仅全局 | 一致 | 有差异 | 缺失 | 未探测 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [name, counts] of Object.entries(roots)) {
    lines.push('| ' + [cell(name), counts.own, counts.inherited, counts.linked, counts.globalOnly,
      counts.matched, counts.partial, counts.missing, counts.untested].join(' | ') + ' |')
  }
  lines.push('', '## 逐项结构', '',
    '| 完整路径 | 类别 | 参考类型与来源 | 结构 | 字段差异（参考 → 目标） | 现有模块路径 |',
    '| --- | --- | --- | --- | --- | --- |')
  const show = value => value === undefined ? '—' : JSON.stringify(value)
  for (const row of rows) {
    const changes = row.differences.map(field => field + ' ' + show(row.reference[field]) + ' → ' + show(row.target[field]))
    const origin = row.reference.depth ? '继承 ' + row.reference.depth + ' 层' : '自有'
    lines.push('| ' + [row.id, row.scope === 'static' ? '静态' : '原型', row.reference.kind + ' · ' + origin,
      labels[row.status], changes.join('、') || '—', row.modulePaths.join('、') || '—'].map(cell).join(' | ') + ' |')
  }
  if (extra.length) {
    lines.push('', '## 目标端额外成员', '')
    for (const item of extra) lines.push('- ' + cell(item.id) + '（' + cell(item.target.kind) + '）')
  }
  return lines.join('\n') + '\n'
}

export async function writeGlobalMembers(directory, reference, target, metadata) {
  const report = compareGlobalMembers(reference, target, metadata)
  await Promise.all([
    writeFile(join(directory, 'global-members.json'), JSON.stringify(report, null, 2) + '\n'),
    writeFile(join(directory, 'global-members.md'), globalMembersMarkdown(report)),
  ])
}
