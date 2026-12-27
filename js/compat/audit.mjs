import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { errorBranches, renderErrorBranches } from './error-branches.mjs'
import { reviewCsv, reviewMarkdown, reviewPaths, sampleCondition } from './path-review.mjs'
import { renderReviewPage } from './review-page.mjs'
import { compareGaps } from './gaps.mjs'
import { selectionPlan } from './selection.mjs'

// NODE_API_144.md 中明确只有平台拒绝分支的三项。历史文档只决定复核对象，不作为本轮执行证据。
const legacy = new Map([
  ['node:crypto.setEngine', [28, 'Android 系统密码提供程序不提供可切换的 OpenSSL ENGINE。']],
  ['node:process.dlopen', [106, '系统会话没有 Node-API 扩展装载环境。原生的对应拒绝条件为 --no-addons。']],
  ['node:process.execve', [108, '脚本共享宿主进程，不能替换进程映像。原生对应拒绝分支需在 Worker 中验证。']],
])

// 736 项报告的公开结构均可见，但以下分支在当时的实现中不可用。保留审阅时的版本，便于实现更新后复查。
const manualRevision = '83a9531b4217616606b57ddf16b12738150790aa'
const manualChecks = new Map([
  ['node:child_process.fork', {
    branch: 'fork-ipc', types: ['call', 'event'], source: 'js/src/child-process.js:281-293',
    finding: '参数校验后直接拒绝派生。原拒绝测试没有创建子进程。',
    requirement: '用授权脚本派生子进程并验证 IPC 消息往返。',
  }],
  ['node:cluster.fork', {
    branch: 'fork-ipc', types: ['call', 'event'], source: 'js/src/cluster.js:102-120',
    finding: '无授权时拒绝创建，允许命令后仍拒绝 IPC。主进程配置不能证明已派生工作进程。',
    requirement: '通过集群入口创建工作进程并验证 IPC 消息往返。',
  }],
  ['node:cluster.Worker.prototype.disconnect', {
    branch: 'connected-ipc', types: ['call', 'event'], source: 'js/src/cluster.js:48-54',
    finding: '已连接的工作进程会触发不支持错误。旧用例只对空集群执行 cluster.disconnect。',
    requirement: '对已建立 IPC 的实际工作进程执行 disconnect 并确认连接关闭。',
  }],
  ['node:repl.start', {
    branch: 'isolated-default-eval', types: ['call'], source: 'js/src/repl.js:150,281-283',
    finding: '工厂传入默认选项时被构造器拒绝。旧用例显式共享全局或传入自定义求值器。',
    requirement: '通过 start 在 useGlobal 为 false 且未传 eval 时求值并验证隔离。',
  }],
  ['node:repl.REPLServer', {
    branch: 'isolated-default-eval', types: ['constructor', 'call'], source: 'js/src/repl.js:42-43,133-150',
    finding: '默认隔离求值不可用。原用例检查工厂对象的实例类型，没有直接验证该构造分支。',
    requirement: '直接创建 REPLServer，在 useGlobal 为 false 且未传 eval 时求值并验证隔离。',
  }],
])

const shape = new Set(['signature', 'prototype', 'descriptor'])
const actions = new Set(['call', 'constructor', 'event', 'getter', 'setter'])
const limited = new Set(['errorOnly', 'warningOnly', 'borrowedOnly', 'errorAndBorrowed', 'errorWithValue', 'borrowedWithValue'])
const labels = {
  direct: '有正向操作', value: '仅值或身份', errorOnly: '仅错误', warningOnly: '仅警告', borrowedOnly: '仅借用',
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
  'event-source-loopback': '只允许本例的 HTTP 事件流来源，重连时继续核验',
  'web-storage': '仅授权本例持久化文件，四次独立启动依次核对写入、修改、清空和重新打开',
  'worker-files': '单独核准直接子 Worker 的固定入口及参数，父子使用本例的同一临时目录',
  'tcp-family-loopback': '仅在自建回环端点验证两种地址族的连接回退和聚合错误',
  'http2-limit-loopback': '用自有临时证书核对 TLS 监听上限与恢复后的 HTTP/2 请求',
  'secure-limit-loopback': '在本机临时端口核验 TLS 和 HTTPS 连接上限及恢复后的完整响应',
  'tls-family-loopback': '使用专用回环地址及临时证书核验 TLS 客户端的双栈回退',
  'http-upgrade-loopback': '仅限明确授权的同一回环 HTTP 与 TCP 端点',
  'http-lifecycle-loopback': '仅授权本例的回环 HTTP 和 TCP 端点，读取响应头或首段正文后再验证取消与关闭顺序',
  'dns-review-loopback': '自建回环解析器与固定的测试域名',
  'dgram-review-loopback': '测试只使用 IPv4 回环接口和临时 UDP 端口，组播只在本机加入与退出',
  'dns-local-service': '本机 hosts 映射的回环地址，端口只用于查询服务名称',
  'app-usage': '仅验证当前应用身份和资源查询，不允许变更身份或调度',
  'app-current-identity': '固定脚本仅提交当前应用的原值，Android 原值匹配时不进入系统设置调用，前后核对身份与组不变',
  'app-current-priority': '独立非特权进程用自身刚读取的优先级调用设置接口并回读。Android 仅测试服务主线程，不验证调高或调低',
  'bound-socket': '仅使用预留的四个本机 IPv4 端口，文件描述符编号仅在当前会话内有效',
  'https-listener-loopback': '仅在本机回环地址的临时端口启停 HTTPS 监听，不含客户端握手',
  'certificate-exchange': '两端分别在本地临时创建测试证书，独立验证公开接口的结果',
  'tls-loopback': '仅限测试回环 TLS 端点与测试证书',
  'node-release-metadata': '显式启用 useNodeReleaseMetadata',
  'no-warnings': '显式关闭默认警告输出，仍交付脚本事件',
  'worker-inspector': '仅在宿主同意后允许直接子 Worker 调试父环境',
  'inspector-loopback': '宿主仅允许当前 Inspector 监听指定 IPv4 回环端口',
  pty: '当前会话独占的伪终端，不重定向应用或用户的标准流',
  'script-command': '仅授权指定的本地脚本命令',
  fork: '仅允许指定脚本建立父子会话 IPC，不能执行系统命令或共享系统句柄',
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
  'node:fs.Dir': 'Node.js 24 的公开创建入口为 fs.opendir、fs.opendirSync 和 fs.promises.opendir。直接构造需要内部句柄。只传路径虽能得到对象，但不能读目录或正常关闭。',
  'node:http.OutgoingMessage.prototype.pipe': '输出流不提供读取端。原生对此操作也拒绝建立读取管道。',
  'node:http.ServerResponse.prototype.pipe': '服务端响应继承只写的 OutgoingMessage.pipe。只有收到的请求体才提供读取端。',
  'node:http.ClientRequest.prototype.pipe': '客户端请求继承只写的 OutgoingMessage.pipe。可读取的是收到的响应体。',
  'node:http.OutgoingMessage.prototype.write': '独立的 OutgoingMessage 无具体报头生成器。派生响应对象的写入需另列。',
  'node:http.OutgoingMessage.prototype.setHeaders': '需使用有效的 Map 或 Headers，并核对更新后的报头。',
  'node:http.ServerResponse.prototype.appendHeader': '须在发送报头前追加，检查重复值或实际响应。',
  'node:http.WebSocket': '需显式授权回环端点并完成构造及连接。原型方法不替代构造器证据。',
  'node:module.findPackageJSON': '需可解析的项目文件与包清单，核对返回的清单路径。',
  'node:process.setUncaughtExceptionCaptureCallback': '与 domain 模式互斥。应在加载 domain 前验证正常安装与清理。',
  'node:util.MIMEParams.prototype.set': '需设置合法键值并验证读取或序列化结果。',
}

// 工厂创建的实例可用于校验身份和方法，但不能用来证明直接调用构造器有效。
const objectSources = new Map([
  ['Navigator', '全局 navigator'],
  ['Crypto', '全局 crypto'],
  ['SubtleCrypto', 'crypto.subtle'],
  ['CryptoKey', 'crypto.subtle 的密钥生成或导入方法'],
  ['AbortSignal', 'AbortController 实例的 signal 属性或 AbortSignal 的静态工厂'],
  ['MessagePort', 'MessageChannel 的 port1 或 port2'],
  ['ReadableStreamDefaultController', '普通 ReadableStream 底层源的 start 或 pull 回调'],
  ['ReadableByteStreamController', '字节型 ReadableStream 底层源的 start 或 pull 回调'],
  ['ReadableStreamBYOBRequest', '字节流控制器有待填充缓冲区时的 byobRequest 属性'],
  ['WritableStreamDefaultController', 'WritableStream 底层接收器的 start 或 write 回调'],
  ['TransformStreamDefaultController', 'TransformStream 转换器的 start 或 transform 回调'],
  ['Performance', '全局 performance 或 perf_hooks.performance'],
  ['PerformanceEntry', '性能时间线的 getEntries() 等查询结果'],
  ['PerformanceMeasure', 'performance.measure() 的返回值'],
  ['PerformanceObserverEntryList', 'PerformanceObserver 的通知回调'],
  ['PerformanceResourceTiming', 'performance.markResourceTiming() 的返回值'],
])

function restrictedReason(id, current) {
  if (current.classification === 'warningOnly') {
    if (id === 'node:http2.Http2ServerResponse.prototype.statusMessage' &&
        current.tests.some(item => item.verified && item.type === 'warning' && item.id === 'behavior/http-review-frame-information')) {
      return 'HTTP/2 不支持状态文本。两端读取均为空串，写入被忽略，重复访问只收到一次 UnsupportedWarning。'
    }
    return '当前只核对警告分支，未登记正向调用。'
  }
  if (!['errorOnly', 'errorWithValue'].includes(current.classification)) return
  const [module, type, ...rest] = id.split('.')
  if (!rest.length && ['global', 'node:stream/web', 'node:perf_hooks', 'node:worker_threads'].includes(module) &&
      objectSources.has(type)) {
    const code = type === 'MessagePort' ? 'ERR_CONSTRUCT_CALL_INVALID' : 'ERR_ILLEGAL_CONSTRUCTOR'
    return '原生不允许直接构造，预期错误为 ' + code + '。实例来源为 ' + objectSources.get(type) + '。'
  }
  if (id === 'node:crypto.KeyObject') {
    return '仅传入密钥类型不能直接构造 KeyObject。公开工厂包括 createSecretKey、createPublicKey 和 createPrivateKey。'
  }
  if (id.endsWith('.pipe') && ['node:crypto', 'node:fs', 'node:stream'].includes(module)) {
    return '该流只能写入，不能作为管道的读取端。原生和目标均通过 error 事件报告 ERR_STREAM_CANNOT_PIPE。'
  }
  if (id.startsWith('node:assert') && id.endsWith('.fail')) {
    return 'fail 的预期行为就是抛出断言错误或调用方传入的异常，没有正常返回分支。'
  }
  if (id.startsWith('node:fs') && id.endsWith('.prototype.throw')) {
    return '异步迭代器的 throw() 用于注入异常。样本核对新建迭代器以传入的原异常拒绝，正常取值通过 next() 验证。'
  }
  if (id.startsWith('node:sea.')) {
    return '两端均未以 Node.js 单文件可执行应用运行，访问内嵌资源时返回 ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION。'
  }
  if (id.includes('Stream.toAsyncStreamable')) return '批量读取需要显式启用实验启动参数并提供可读流。'
}

function condition(id) {
  if (legacy.has(id)) return legacy.get(id)[1]
  if (Object.hasOwn(reasons, id)) return reasons[id]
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

function boundaryReason(test, observed) {
  const reason = test.platformReason ?? test.reason
  if (!observed || test.category !== 'boundary' || test.status !== 'PLATFORM_LIMITED') return reason
  // 只有独立探针明确给出两端的可用性时，才把具体检查归属于提供该 API 的一端。
  try {
    if (JSON.parse(test.reference.value)?.available !== true || JSON.parse(test.target.value)?.available !== false) return reason
  } catch {
    return reason
  }
  if (test.apis?.includes('node:process.mainModule')) {
    return 'Android 默认直接求值时该属性存在，值为 undefined。CommonJS 文件入口另行验证。'
  }
  if (test.apis?.some(path => path.startsWith('node:process.release.') || path === 'node:process.noProcessWarnings')) {
    return '默认会话未设置该字段。' + reason
  }
  const scope = 'Android 端未导出该入口，只核对了它是否存在。'
  if (reason?.startsWith('仅')) return scope + 'Node.js 端' + reason
  return scope + (reason ?? '')
}

function compact(test, type) {
  const reference = test.reference?.status?.toUpperCase()
  const target = test.target?.status?.toUpperCase()
  const status = test.status
  const bothPassed = reference === 'PASS' && target === 'PASS'
  const observed = bothPassed && (status === 'PASS' || status === 'PLATFORM_LIMITED')
  return {
    id: test.id, type, mode: test.mode ?? 'default', status, reference, target,
    ...(Array.isArray(test.flags) && test.flags.length ? { flags: test.flags } : {}),
    ...(test.measurement ? { measurement: test.measurement } : {}),
    verified: bothPassed && status === 'PASS' && type !== 'boundary',
    ...(type === 'boundary' ? {
      observed, reason: boundaryReason(test, observed),
    } : {}),
  }
}

function index(report, boundaryIds) {
  const paths = new Map()
  for (const test of report?.tests ?? []) {
    if (boundaryIds.has(test.id) || test.category === 'structure' || test.category === 'boundary') continue
    for (const id of new Set(test.verifiedApis)) {
      const type = test.verificationTypes?.[id]
      if (!type || shape.has(type)) continue
      if (!paths.has(id)) paths.set(id, [])
      const item = compact(test, type)
      if (test.verifiedBranches?.[id]) item.branch = test.verifiedBranches[id]
      paths.get(id).push(item)
    }
  }
  return paths
}

// 只有双端通过的显式样本才能说明适用条件。相同 API 的不同运行模式并列展示，不从名称反推能力。
function scopeOf(id, item) {
  if (!item.verified || (!actions.has(item.type) && item.type !== 'value')) return []
  const condition = sampleCondition(item, modes)
  const notes = condition ? [condition] : []
  // 这些限定来自具体契约断言。未提供同名契约或契约未通过时不引用。
  if (['behavior/parity-tls-finished-state', 'behavior/review-tls-before-handshake'].includes(item.id) &&
      ['node:tls.TLSSocket.prototype.getFinished', 'node:tls.TLSSocket.prototype.getPeerFinished'].includes(id)) {
    notes.push('握手前返回 undefined、销毁后返回 null。这两项结果不能证明握手完成后能读取 Finished 字节')
  }
  if (item.id === 'behavior/parity-v8-coverage-idle') {
    notes.push('未启用覆盖目录时的调用，不证明启用后能采集或停止计数')
  }
  if (item.id === 'integration/parity-memory-v8-coverage') {
    notes.push('核对项目模块的兼容覆盖计数及增量输出，不能据此推断可读取 V8 内部计数')
  }
  return notes
}

// 错误归因只对应双端核实过的用例和接收者。不能据同名方法或另一个运行模式推断失败原因。
function rejectionScope(id, item) {
  if (!item.verified || item.type !== 'error') return
  if (item.id === 'behavior/review-platform-invalid-identity') {
    if (id === 'node:os.setPriority') return '仅核对越界和非整数优先级触发 ERR_OUT_OF_RANGE，未提交有效调度变更。'
    if (id === 'node:process.initgroups' || id === 'node:process.setgroups') {
      return '仅核对用户或组参数类型错误，未更改补充组列表。有效变更需宿主授权并受系统权限约束。'
    }
  }
  if (item.id === 'behavior/review-platform-worker-restrictions') {
    if (id === 'node:process.abort') return '只在 Worker 内验证 ERR_WORKER_UNSUPPORTED_OPERATION，未在主进程触发异常终止。'
    if (['node:process.chdir', 'node:process.initgroups', 'node:process.setgroups'].includes(id)) {
      return 'Worker 在操作前拒绝调用，返回 ERR_WORKER_UNSUPPORTED_OPERATION。'
    }
  }
  if (id === 'node:tls.TLSSocket.prototype.resetAndDestroy' && item.id === 'behavior/review-tls-tlssocket-close') {
    return '新建的 TLS 套接字没有可直接重置的 TCP 句柄。两端均抛出 ERR_INVALID_HANDLE_TYPE。'
  }
  if (id === 'node:tls.TLSSocket.prototype.renegotiate' && item.id === 'behavior/review-tls-settings') {
    return '仅核对无效选项和无效回调触发 ERR_INVALID_ARG_TYPE，未发起 TLS 重新协商。'
  }
  const type = { 'behavior/review-tty-input': 'ReadStream', 'behavior/review-tty-output': 'WriteStream' }[item.id]
  if (!type || item.mode !== 'pty' || !id.startsWith('node:tty.' + type + '.prototype.')) return
  switch (id.split('.').at(-1)) {
    case 'connect': return '在已打开的伪终端上无参数调用 connect，核对 ERR_MISSING_ARGS，未尝试建立网络连接。'
    case 'resetAndDestroy': return '伪终端没有可重置的 TCP 句柄，resetAndDestroy 抛出 ERR_INVALID_HANDLE_TYPE。'
    case 'compose': return '在伪终端的读取端已到达 EOF 后调用 compose，核对输入不再可读时的拒绝。'
  }
}

function describeScope(id, current, gap, boundaries) {
  const structural = current.status === 'MISSING' || current.status === 'PARTIAL'
  const notes = new Set(current.tests.flatMap(item => scopeOf(id, item)))
  const observed = boundaries.filter(item => item.observed && item.reason)
  const parts = []
  if (structural && gap?.reason) parts.push(gap.reason)
  if (notes.size) parts.push([...notes].join('。') + '。')
  const restriction = restrictedReason(id, current)
  if (restriction) parts.push(restriction)
  for (const reason of new Set(current.tests.map(item => rejectionScope(id, item)).filter(Boolean))) parts.push(reason)
  for (const reason of new Set(observed.map(item => item.reason))) parts.push(reason)
  if (!parts.length && ['borrowedOnly', 'borrowedWithValue', 'errorAndBorrowed'].includes(current.classification)) {
    parts.push('仅借用其他接收者，未用该类型的真实对象直接验证。')
  }
  if (!parts.length || legacy.has(id) || id === 'node:fs.Dir') parts.push(condition(id))
  return { notes: [...notes], condition: parts.join(' ') }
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
  else if (types.has('warning')) classification = 'warningOnly'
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

function branchResult(item, check, api) {
  const passed = item.tests.filter(test =>
    test.verified && test.branch === check.branch && check.types.includes(test.type))
  const linkedOnly = (api?.tests ?? []).filter(id => !item.tests.some(test => test.id === id))
  return { ...item, linkedOnly, branchVerified: passed.length > 0, branchTests: passed.map(test => test.id) }
}

// 结构、正常调用、值核对和平台边界分列。历史记录与本轮按路径取并集，防止样本取消后被误计为解决。
function collectAudit({ report, baseline, gapBaseline, auditBaseline = baseline, boundaries = [] }) {
  const scope = compareGaps(gapBaseline, report)
  const original = new Set(gapBaseline ? scope.rows.map(item => item.id) : [])
  const gaps = new Map([...scope.rows, ...scope.newGaps].map(row => [row.id, row]))
  const observations = new Map()
  const probes = new Map()
  for (const test of report.tests) {
    if (test.category === 'boundary') probes.set(test.id, test)
  }
  for (const test of report.boundaries ?? []) probes.set(test.id, test)
  for (const test of boundaries) probes.set(test.id, test)
  // 有平台差异的场景用例也可解释关联路径，但不能替代逐项能力探测或扩大复核基线。
  const scenarios = report.tests.filter(test => test.status === 'PLATFORM_LIMITED' && !probes.has(test.id))
  for (const test of [...probes.values(), ...scenarios]) {
    for (const id of new Set(test.apis)) {
      if (!observations.has(id)) observations.set(id, [])
      observations.get(id).push({ ...compact(test, 'boundary'), scenario: !probes.has(test.id) })
    }
  }
  const boundaryIds = new Set(probes.keys())
  const before = index(auditBaseline, boundaryIds)
  const now = index(report, boundaryIds)
  const paths = new Set([...Object.keys(report.apis), ...Object.keys(auditBaseline?.apis ?? {})])
  const inventory = Object.create(null)
  const rows = []
  const scoped = []
  const manual = []
  for (const id of paths) {
    const previous = describe(auditBaseline?.apis[id], before.get(id))
    const current = describe(report.apis[id], now.get(id))
    const boundaryCases = observations.get(id) ?? []
    if (current.classification !== 'absent') {
      inventory[id] = { status: current.status, classification: current.classification }
    }
    // 人工发现的缺口既不扩充历史复核分母，也不覆盖原有错误、借用和其他模式的证据。
    const check = manualChecks.get(id)
    if (check) {
      const scope = describeScope(id, current, gaps.get(id), boundaryCases)
      manual.push({
        id, ...check,
        ...(scope.notes.length ? scope : {}),
        previous: branchResult(previous, check, auditBaseline?.apis[id]),
        current: branchResult(current, check, report.apis[id]),
        boundaries: boundaryCases,
      })
      continue
    }
    const previouslyReviewed = watch(previous) || (previous.status !== 'NOT_LISTED' && legacy.has(id))
    const reviewed = previouslyReviewed || watch(current) || legacy.has(id) || boundaryCases.some(item => !item.scenario)
    if (!reviewed && !current.tests.length) continue
    const { notes, condition } = describeScope(id, current, gaps.get(id), boundaryCases)
    if (!reviewed && !notes.length) continue
    const target = reviewed ? rows : scoped
    target.push({
      id, inGapBaseline: original.has(id), previous, current,
      ...(auditBaseline && reviewed ? { previouslyReviewed } : {}),
      legacy: legacy.has(id) ? 'docs/NODE_API_144.md #' + legacy.get(id)[0] : undefined,
      condition, notes,
      boundaries: boundaryCases,
      gainedDirect: previous.classification !== 'absent' && previous.classification !== 'direct' &&
        current.classification === 'direct',
    })
  }
  const all = Object.values(inventory)
  const summary = {
    scanned: all.length, shape: tally(all, row => row.status), evidence: tally(all, row => row.classification),
    gapBaseline: original.size, reviewed: rows.length, outsideGapBaseline: rows.filter(row => !row.inGapBaseline).length,
    ...(auditBaseline ? { reviewedBaseline: rows.filter(row => row.previouslyReviewed).length } : {}),
    legacy: rows.filter(row => row.legacy).length,
    scopedSamples: rows.filter(row => row.notes.length).length + scoped.length,
    gainedDirect: rows.filter(row => row.gainedDirect).length,
    observedBoundaries: rows.filter(row => row.boundaries.some(test => test.observed && !test.scenario)).length,
    manual: {
      tracked: manual.length,
      previouslyVerified: manual.filter(row => row.previous.branchVerified).length,
      verified: manual.filter(row => row.current.branchVerified).length,
    },
  }
  const audit = {
    schemaVersion: 1, metadata: version(report), baseline: version(baseline),
    gapBaseline: version(gapBaseline), auditBaseline: version(auditBaseline),
    summary, modes, inventory, rows, scoped, manualRevision, manual,
  }
  // 复核基线用来保留曾经只有错误的路径，逐项行为增减则始终与回归基线比较。
  const previousSamples = baseline === auditBaseline ? before : index(baseline, boundaryIds)
  const regression = baseline && new Map(Object.entries(baseline.apis).map(([id, api]) => [
    id, { status: api.status, classification: describe(api, previousSamples.get(id)).classification },
  ]))
  return { audit, report, auditBaseline, before, now, observations, regression }
}

export function auditApis(input) {
  return collectAudit(input).audit
}

function sampleMode(item) {
  return item.flags?.length ? item.mode + ' · 启动参数 ' + item.flags.join(' ') : item.mode
}

const text = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('|', '&#124;').replaceAll('`', '&#96;').replaceAll('[', '&#91;').replaceAll(']', '&#93;').replace(/[\r\n]+/g, ' ')

function render({ metadata, baseline, auditBaseline, gapBaseline, summary, rows, scoped, manualRevision, manual }) {
  const lines = [
    '# Node.js API 错误分支与运行条件复核', '',
    '[全量分类](api-audit.json) · [错误分支](error-branches.md) · [原始清单追踪](api-gaps.md) · [双端结果](compatibility.json)', '',
    '本次 ' + text(metadata.generatedAt ?? '时间未知') + '，参考端 ' + text(metadata.referenceVersion ?? '未记录版本') +
      '，共检查 ' + summary.scanned + ' 条公开路径。' +
      (auditBaseline ? '复核基线为 ' + text(auditBaseline.generatedAt ?? '时间未知') + ' 的 ' + auditBaseline.tests + ' 项用例。' : ''), '',
    ...(metadata.selection?.length ? ['本次仅统计所选的 ' + metadata.tests + ' 个用例，证据分类不代表完整测试计划的结果。', ''] : []),
    ...(baseline ? ['回归基线为 ' + text(baseline.generatedAt ?? '时间未知') + ' 的 ' + baseline.tests + ' 项用例。', ''] : []),
    '逐项列出本次与复核基线中缺失、部分匹配、仅验证错误或借用方法的路径，以及旧文档中的拒绝分支和有运行条件的样本。' +
      (gapBaseline ? '本表不更改原始 ' + summary.gapBaseline + ' 条缺口的分母。' : ''), '',
    ...(auditBaseline ? ['复核基线保留 ' + summary.reviewedBaseline + ' 条路径，本次另有 ' +
      (summary.reviewed - summary.reviewedBaseline) + ' 条新进入复核范围。', ''] : []),
    '有 ' + summary.scopedSamples + ' 条路径的通过样本注明了运行条件。其中 ' + scoped.length +
      ' 条在复核集合之外，单列于附表。条件仅说明该样本如何执行，不推定其他模式也通过或不可用。边界记录仅说明关联用例观察到的结果。', '',
    '正向操作包括调用、构造、读写访问器或事件。仅比较值与身份、核对结构、检查平台边界均不算正常调用成功。' +
      '原生未通过或目标未通过的用例不能提供通过证据。没有明确样本不等于接口缺失。', '',
    '结构缺失 ' + (summary.shape.MISSING ?? 0) + '，部分匹配 ' + (summary.shape.PARTIAL ?? 0) +
      '。下列证据分类按路径互斥，与结构状态可重叠。', '',
    ...Object.entries(summary.evidence).map(([key, count]) => '- ' + labels[key] + ' ' + count + ' 条'),
    '', '## 逐项复核（' + summary.reviewed + '）', '',
    '| API | 复核基线结构与证据 | 本次结构与证据 | 条件或原因 | 本次用例与模式 |',
    '| --- | --- | --- | --- | --- |',
  ]
  const state = item => item.status + ' · ' + labels[item.classification]
  for (const row of [...rows, ...scoped]) {
    if (row === scoped[0]) {
      lines.push('', '## 附表 · 其他注明运行条件的样本', '',
        '| API | 复核基线结构与证据 | 本次结构与证据 | 条件 | 本次用例与模式 |',
        '| --- | --- | --- | --- | --- |')
    }
    const samples = [...row.current.tests, ...row.boundaries].map(item => {
      const result = item.scenario ? '关联场景差异' : item.type === 'boundary' ? (item.observed ? '边界已观察' : '边界未核实') : item.type
      return text([item.id, sampleMode(item), item.branch, result, item.status].filter(Boolean).join(' · '))
    })
    const condition = row.condition + (row.legacy ? ' ' + row.legacy : '')
    lines.push('| ' + [text(row.id), state(row.previous), state(row.current), text(condition), samples.join('<br>') || '未登记'].join(' | ') + ' |')
  }
  if (manual.length) {
    lines.push('', '## 人工复核的指定分支（' + manual.length + '）', '',
      '旧实现依据提交 `' + manualRevision + '` 复核。本栏独立计数，不并入上方复核集合。' +
        '仅当用例明确声明对应分支和操作、两端均执行成功且比较通过时才算已核验。其他调用与错误分支仍保留。', '',
      '复核基线有 ' + summary.manual.previouslyVerified + ' 条具备该分支证据，本次有 ' + summary.manual.verified +
        ' 条。通过仅针对相应样本与运行模式。', '',
      '| API | 旧实现与位置 | 指定分支 | 复核基线 → 本次 | 本次用例与模式 |',
      '| --- | --- | --- | --- | --- |')
    const branch = item => item.branchVerified ? '已核验' : '未核验'
    for (const row of manual) {
      const samples = [...row.current.tests, ...row.boundaries].map(item => {
        const scope = row.current.branchTests.includes(item.id) ? '指定分支已核验' : '未提供指定分支通过证据'
        return text([item.id, sampleMode(item), item.branch, item.type, item.status, scope].filter(Boolean).join(' · '))
      })
      for (const id of row.current.linkedOnly) samples.push(text(id) + ' · 仅关联')
      const transition = branch(row.previous) + ' → ' + branch(row.current)
      const requirement = [row.requirement, row.condition].filter(Boolean).join(' ')
      lines.push('| ' + [text(row.id), text(row.finding + ' ' + row.source), text(requirement), transition,
        samples.join('<br>') || '未登记'].join(' | ') + ' |')
    }
  }
  const used = new Set([...rows, ...scoped, ...manual].flatMap(row => [...row.current.tests, ...row.boundaries].map(test => test.mode)))
  lines.push('', '## 本次运行条件', '')
  for (const mode of [...used].sort()) lines.push('- ' + text(mode) + ' · ' + text(modes[mode] ?? '参见测试配置'))
  return lines.join('\n') + '\n'
}

export async function writeAudit(directory, input) {
  const collected = collectAudit(input)
  const { audit } = collected
  const branches = errorBranches(collected, actions)
  const review = reviewPaths(collected)
  await mkdir(directory, { recursive: true })
  await Promise.all([
    writeFile(join(directory, 'api-review.json'), JSON.stringify(review, null, 2) + '\n'),
    writeFile(join(directory, 'api-review.html'), renderReviewPage(review)),
    writeFile(join(directory, 'api-review.csv'), reviewCsv(review)),
    writeFile(join(directory, 'api-review.md'), reviewMarkdown(review, text)),
    writeFile(join(directory, 'api-audit.json'), JSON.stringify(audit, null, 2) + '\n'),
    writeFile(join(directory, 'api-audit.md'), render(audit)),
    writeFile(join(directory, 'error-branches.json'), JSON.stringify(branches, null, 2) + '\n'),
    writeFile(join(directory, 'error-branches.md'), renderErrorBranches(branches, text, sampleMode)),
  ])
  return audit
}

// 也可只读复核已归档的完整报告，不启动设备或重新执行测试。
if (import.meta.main) {
  const { values } = parseArgs({ options: {
    report: { type: 'string' }, baseline: { type: 'string' }, 'gap-baseline': { type: 'string' },
    'audit-baseline': { type: 'string' },
    boundary: { type: 'string', multiple: true, default: [] }, out: { type: 'string' },
  } })
  if (!values.report || !values.out) throw Error('请指定 --report compatibility.json 和 --out 输出目录')
  const load = async file => file && JSON.parse(await readFile(file, 'utf8'))
  const report = await load(values.report)
  const auditBaseline = await load(values['audit-baseline'])
  if (auditBaseline !== undefined) selectionPlan({ only: report.metadata?.selection?.join(',') || undefined }, auditBaseline)
  const observed = new Map([...report.tests, ...(report.boundaries ?? [])].map(item => [item.id, item]))
  const boundaries = values.boundary.map(id => {
    const item = observed.get(id)
    if (!item) throw Error('未知边界用例 ' + id)
    return item
  })
  const result = await writeAudit(values.out, {
    report, baseline: await load(values.baseline), gapBaseline: await load(values['gap-baseline']), auditBaseline, boundaries,
  })
  console.log(JSON.stringify(result.summary))
}
