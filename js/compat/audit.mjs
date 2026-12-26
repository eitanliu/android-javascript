import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { compareGaps } from './gaps.mjs'

// NODE_API_144.md 中明确只有平台拒绝分支的三项。历史文档只决定复核对象，不作为本轮执行证据。
const legacy = new Map([
  ['node:crypto.setEngine', [28, 'Android 系统密码提供程序不提供可切换的 OpenSSL ENGINE。']],
  ['node:process.dlopen', [106, '系统会话没有 Node-API 扩展装载环境。原生的对应拒绝条件为 --no-addons。']],
  ['node:process.execve', [108, '脚本共享宿主进程，不能替换进程映像。原生对应拒绝分支需在 Worker 中验证。']],
])

const shape = new Set(['signature', 'prototype', 'descriptor'])
const actions = new Set(['call', 'constructor', 'event', 'getter', 'setter'])
const limited = new Set(['errorOnly', 'borrowedOnly', 'errorAndBorrowed', 'errorWithValue', 'borrowedWithValue'])
const labels = {
  direct: '有正向操作', value: '仅值或身份', errorOnly: '仅错误', borrowedOnly: '仅借用',
  errorAndBorrowed: '错误与借用', errorWithValue: '错误及值或身份', borrowedWithValue: '借用及值或身份',
  none: '无明确行为证据', absent: '不在本次清单',
}
const modes = {
  default: '普通会话，按用例输入执行',
  memory: '内存卷，不访问宿主目录',
  files: '临时目录读写授权',
  links: '临时目录读写及链接授权',
  loopback: '回环监听授权',
  'websocket-loopback': '仅限测试回环 WebSocket 端点',
  'tls-loopback': '仅限测试回环 TLS 端点与测试证书',
  'node-release-metadata': '显式启用 useNodeReleaseMetadata',
  'no-warnings': '显式关闭默认警告输出，仍交付脚本事件',
  'worker-inspector': '仅在宿主同意后允许直接子 Worker 调试父环境',
  'inspector-loopback': '宿主仅允许当前 Inspector 监听指定 IPv4 回环端口',
  pty: '当前会话独占的伪终端，不重定向应用或用户的标准流',
  'script-command': '仅授权指定的本地脚本命令',
  'app-process-cpu': 'resources 授权，计数归属宿主应用进程',
  'app-main-thread-cpu': 'resources 授权，计数归属宿主应用主线程',
}
const reasons = {
  'node:fs.close': '须先打开有效描述符，再用回调关闭。FileHandle.close 不证明此入口。',
  'node:fs.createWriteStream': '需可写路径，并等待该流关闭后核对落盘或内存卷内容。',
  'node:fs.exists': '需核对原回调的单个布尔参数。自定义 Promise 包装是另一个入口。',
  'node:fs.promises.access': '需在当前文件模式验证可访问的路径与权限位。',
  'node:fs.promises.open': '需打开实际文件并通过返回的 FileHandle 读写或查询。',
  'node:fs.promises.readdir': '需列出实际存在的目录并核对返回条目。',
  'node:fs.promises.realpath': '需解析存在的路径。默认授权目录只返回虚拟路径。',
  'node:fs.Dir': 'opendir 取得的实例可验证类型或迭代，不能据此断言直接构造成功。',
  'node:http.OutgoingMessage.prototype.pipe': '输出流不提供读取端。原生对此操作也拒绝建立读取管道。',
  'node:http.OutgoingMessage.prototype.write': '独立的 OutgoingMessage 无具体报头生成器。派生响应对象的写入需另列。',
  'node:http.OutgoingMessage.prototype.setHeaders': '需使用有效的 Map 或 Headers，并核对更新后的报头。',
  'node:http.ServerResponse.prototype.appendHeader': '须在发送报头前追加，检查重复值或实际响应。',
  'node:http.WebSocket': '需显式授权回环端点并完成构造及连接。原型方法不替代构造器证据。',
  'node:module.findPackageJSON': '需可解析的项目文件与包清单，核对返回的清单路径。',
  'node:process.setUncaughtExceptionCaptureCallback': '与 domain 模式互斥。应在加载 domain 前验证正常安装与清理。',
  'node:util.MIMEParams.prototype.set': '需设置合法键值并验证读取或序列化结果。',
}

function condition(id) {
  if (legacy.has(id)) return legacy.get(id)[1]
  if (Object.hasOwn(reasons, id)) return reasons[id]
  if (id.startsWith('node:tty.')) return '显式开启 pseudoTerminal 后使用会话独占的终端对。未授权时保留无终端环境。'
  if (id.startsWith('node:inspector')) {
    if (id.endsWith('.waitForDebugger')) return '需先启用调试监听，未监听时只能核对 ERR_INSPECTOR_NOT_ACTIVE。'
    if (id.endsWith('.connectToMainThread')) return '需在 Worker 中连接主线程调试后端。主线程只验证 ERR_INSPECTOR_NOT_WORKER。'
    if (id.endsWith('.Network')) return '网络检查依赖相应的实验开关，命名空间身份与参数错误不证明网络事件已启用。'
    if (id.endsWith('.DOMStorage')) return '存储检查依赖相应的实验开关，命名空间身份与参数错误不证明协议域可用。'
  }
  return '按本次用例的明确断言复核。未观察到成功操作不能推断实现不存在。'
}

function version(report) {
  if (!report) return null
  const { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection } = report.metadata ?? {}
  return { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection, tests: report.tests.length }
}

function compact(test, type) {
  const reference = test.reference?.status?.toUpperCase()
  const target = test.target?.status?.toUpperCase()
  const status = test.status
  const bothPassed = reference === 'PASS' && target === 'PASS'
  return {
    id: test.id, type, mode: test.mode ?? 'default', status, reference, target,
    verified: bothPassed && status === 'PASS' && type !== 'boundary',
    ...(type === 'boundary' ? {
      observed: bothPassed && (status === 'PASS' || status === 'PLATFORM_LIMITED'),
      reason: test.platformReason ?? test.reason,
    } : {}),
  }
}

function index(report, boundaryIds) {
  const paths = new Map()
  for (const test of report?.tests ?? []) {
    if (boundaryIds.has(test.id) || test.category === 'structure') continue
    for (const id of new Set(test.verifiedApis)) {
      const type = test.verificationTypes?.[id]
      if (!type || shape.has(type)) continue
      if (!paths.has(id)) paths.set(id, [])
      paths.get(id).push(compact(test, type))
    }
  }
  return paths
}

function describe(api, tests = []) {
  if (!api) return { status: 'NOT_LISTED', classification: 'absent', tests: [] }
  const verified = tests.filter(item => item.verified)
  const types = new Set(verified.map(item => item.type))
  const direct = verified.filter(item => actions.has(item.type))
  let classification = 'none'
  if (direct.length) classification = 'direct'
  else if (types.has('error') && types.has('borrowed')) classification = 'errorAndBorrowed'
  else if (types.has('error')) classification = types.has('value') ? 'errorWithValue' : 'errorOnly'
  else if (types.has('borrowed')) classification = types.has('value') ? 'borrowedWithValue' : 'borrowedOnly'
  else if (types.has('value')) classification = 'value'
  return {
    status: api.status, classification, tests,
    directModes: [...new Set(direct.map(item => item.mode))],
    unverified: tests.filter(item => !item.verified).map(item => item.id),
  }
}

function watch(item) {
  return item.status === 'MISSING' || item.status === 'PARTIAL' || limited.has(item.classification)
}

function tally(rows, field) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows, field)).map(([key, items]) => [key, items.length]))
}

// 结构、正常调用、值核对和平台边界分列。历史记录与本轮按路径取并集，防止样本取消后被误计为解决。
export function auditApis({ report, baseline, gapBaseline, boundaries = [] }) {
  const scope = compareGaps(gapBaseline, report)
  const original = new Set(gapBaseline ? scope.rows.map(item => item.id) : [])
  const gaps = new Map([...scope.rows, ...scope.newGaps].map(row => [row.id, row]))
  const observations = new Map()
  for (const test of boundaries) {
    for (const id of new Set(test.apis)) {
      if (!observations.has(id)) observations.set(id, [])
      observations.get(id).push(compact(test, 'boundary'))
    }
  }
  const boundaryIds = new Set(boundaries.map(item => item.id))
  const before = index(baseline, boundaryIds)
  const now = index(report, boundaryIds)
  const paths = new Set([...Object.keys(report.apis), ...Object.keys(baseline?.apis ?? {})])
  const inventory = Object.create(null)
  const rows = []
  for (const id of paths) {
    const previous = describe(baseline?.apis[id], before.get(id))
    const current = describe(report.apis[id], now.get(id))
    if (current.classification !== 'absent') {
      inventory[id] = { status: current.status, classification: current.classification }
    }
    if (!watch(previous) && !watch(current) && !legacy.has(id) && !observations.has(id)) continue
    const gap = gaps.get(id)
    const structural = current.status === 'MISSING' || current.status === 'PARTIAL'
    const reason = structural ? gap?.reason : undefined
    rows.push({
      id, inGapBaseline: original.has(id), previous, current,
      legacy: legacy.has(id) ? 'docs/NODE_API_144.md #' + legacy.get(id)[0] : undefined,
      condition: reason ?? condition(id),
      boundaries: observations.get(id) ?? [],
      gainedDirect: previous.classification !== 'absent' && previous.classification !== 'direct' &&
        current.classification === 'direct',
    })
  }
  const all = Object.values(inventory)
  const summary = {
    scanned: all.length, shape: tally(all, row => row.status), evidence: tally(all, row => row.classification),
    gapBaseline: original.size, reviewed: rows.length, outsideGapBaseline: rows.filter(row => !row.inGapBaseline).length,
    legacy: rows.filter(row => row.legacy).length,
    gainedDirect: rows.filter(row => row.gainedDirect).length,
    observedBoundaries: rows.filter(row => row.boundaries.some(test => test.observed)).length,
  }
  return {
    schemaVersion: 1, metadata: version(report), baseline: version(baseline), gapBaseline: version(gapBaseline),
    summary, modes, inventory, rows,
  }
}

const text = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('|', '&#124;').replaceAll('`', '&#96;').replaceAll('[', '&#91;').replaceAll(']', '&#93;').replace(/[\r\n]+/g, ' ')

function render({ metadata, baseline, summary, rows }) {
  const lines = [
    '# Node.js API 错误分支与运行条件复核', '',
    '[全量分类](api-audit.json) · [原始清单追踪](api-gaps.md) · [双端结果](compatibility.json)', '',
    '本次 ' + text(metadata.generatedAt ?? '时间未知') + '，参考端 ' + text(metadata.referenceVersion ?? '未记录版本') +
      '，共检查 ' + summary.scanned + ' 条公开路径。' +
      (baseline ? '复核基线为 ' + text(baseline.generatedAt ?? '时间未知') + ' 的 ' + baseline.tests + ' 项用例。' : ''), '',
    '逐项列出本次与复核基线中缺失、部分匹配、仅验证错误或借用方法的路径，以及旧文档列出的平台拒绝分支。' +
      '本表不更改原始 ' + summary.gapBaseline + ' 条缺口的分母。', '',
    '正向操作包括调用、构造、读写访问器或事件。仅比较值与身份、核对结构、检查平台边界均不算正常调用成功。' +
      '原生未通过或目标未通过的用例不能提供通过证据。没有明确样本不等于接口缺失。', '',
    '结构缺失 ' + (summary.shape.MISSING ?? 0) + '，部分匹配 ' + (summary.shape.PARTIAL ?? 0) +
      '。下列证据分类按路径互斥，与结构状态可重叠。', '',
    ...Object.entries(summary.evidence).map(([key, count]) => '- ' + labels[key] + ' ' + count + ' 条'),
    '', '## 逐项复核', '',
    '| API | 基线结构与证据 | 本次结构与证据 | 条件或原因 | 本次用例与模式 |',
    '| --- | --- | --- | --- | --- |',
  ]
  const state = item => item.status + ' · ' + labels[item.classification]
  for (const row of rows) {
    const samples = [...row.current.tests, ...row.boundaries].map(item => {
      const result = item.type === 'boundary' ? (item.observed ? '边界已观察' : '边界未核实') : item.type
      return text([item.id, item.mode, result, item.status].join(' · '))
    })
    const condition = row.condition + (row.legacy ? ' ' + row.legacy : '')
    lines.push('| ' + [text(row.id), state(row.previous), state(row.current), text(condition), samples.join('<br>') || '未登记'].join(' | ') + ' |')
  }
  const used = new Set(rows.flatMap(row => [...row.current.tests, ...row.boundaries].map(test => test.mode)))
  lines.push('', '## 本次运行条件', '')
  for (const mode of [...used].sort()) lines.push('- ' + text(mode) + ' · ' + text(modes[mode] ?? '参见测试配置'))
  return lines.join('\n') + '\n'
}

export async function writeAudit(directory, input) {
  const audit = auditApis(input)
  await mkdir(directory, { recursive: true })
  await Promise.all([
    writeFile(join(directory, 'api-audit.json'), JSON.stringify(audit, null, 2) + '\n'),
    writeFile(join(directory, 'api-audit.md'), render(audit)),
  ])
  return audit
}

// 也可只读复核已归档的完整报告，不启动设备或重新执行测试。
if (import.meta.main) {
  const { values } = parseArgs({ options: {
    report: { type: 'string' }, baseline: { type: 'string' }, 'gap-baseline': { type: 'string' },
    boundary: { type: 'string', multiple: true, default: [] }, out: { type: 'string' },
  } })
  if (!values.report || !values.out) throw Error('请指定 --report compatibility.json 和 --out 输出目录')
  const load = async file => file && JSON.parse(await readFile(file, 'utf8'))
  const report = await load(values.report)
  const boundaries = values.boundary.map(id => {
    const item = report.tests.find(test => test.id === id)
    if (!item) throw Error('未知边界用例 ' + id)
    return item
  })
  const result = await writeAudit(values.out, {
    report, baseline: await load(values.baseline), gapBaseline: await load(values['gap-baseline']), boundaries,
  })
  console.log(JSON.stringify(result.summary))
}
