const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const initial = require('./review-initial.json')
const platform = require('./platform-initial.json')

const device = 'runtime/src/androidTest/java/android/jsruntime/'
const script = name => 'js/test/contracts/parity-' + name + '.js'
const host = name => 'js/test/host-contracts/' + name + '.js'
const android = name => device + name + 'Test.kt'
const exit = name => 'js/test/process-exit/' + name + '.js'
const audit = name => 'js/test/audit/' + name + '.cjs'

// 保留起点的名称集合。每组只描述用例覆盖的条件，实际可用范围和未对齐原因以对应 API 行为准。
const checks = [
  ['constants', 'RTLD_GLOBAL RTLD_LAZY RTLD_LOCAL RTLD_NOW', '平台标志及别名', script('namespaces')],
  ['constants', 'defaultCoreCipherList', '默认套件来源', script('tls')],
  ['crypto', 'Certificate parsePKCS12', '签名请求、公钥、口令及证书链', audit('rsa'), android('compat/Certificate')],
  ['crypto', 'DiffieHellman DiffieHellmanGroup createDiffieHellman createDiffieHellmanGroup getDiffieHellman',
    '命名组、自定义参数和双向结果', script('dh')],
  ['crypto', 'checkPrime checkPrimeSync generatePrime generatePrimeSync', '大小、类型、余数与回调错误', script('dh')],
  ['crypto', 'fips secureHeapUsed setFips', '未启用状态、关闭请求及堆统计', script('dh')],
  ['crypto', 'encapsulate decapsulate', '密文与共享结果跨端互验', script('kem'), audit('key-exchange'), audit('rsa')],
  ['crypto', 'privateDecrypt privateEncrypt publicDecrypt publicEncrypt', '密钥格式、摘要、标签和往返', 'js/test/rsa.test.cjs', android('compat/Certificate')],
  ['dns', 'getServers setServers', '地址规范化、真实服务器、来源和重试', script('dns-servers'), audit('dns-wire'), android('net/Dns')],
  ['events', 'EventEmitterAsyncResource', '资源编号、回调作用域与销毁', script('async-resource')],
  ['fs', 'Utf8Stream', '同步选项、缓冲、重新打开和结束', host('utf8-log'), host('indirect-files')],
  ['fs', 'accessSync existsSync readFileSync writeFileSync appendFileSync', '实时文件、错误及变体调用', host('synchronous'), host('indirect-files'), android('bridge/HostCalls')],
  ['fs', 'chmod chmodSync chown chownSync lchmod lchmodSync lchown lchownSync', '权限位、归属与链接自身', host('metadata'), host('synchronous'), android('storage/HostFiles')],
  ['fs', 'fchmod fchmodSync fchown fchownSync fstatSync', '改名和同名替换后的句柄归属', host('descriptor'), host('metadata')],
  ['fs', 'closeSync openSync readSync readvSync writeSync writevSync', '定位读写、多缓冲区和关闭', host('synchronous'), host('descriptor')],
  ['fs', 'fdatasyncSync fsyncSync ftruncateSync truncateSync', '刷盘与长度变化', host('synchronous')],
  ['fs', 'futimes futimesSync lutimes lutimesSync utimesSync', '小数秒、句柄和链接时间', host('timestamps'), host('metadata')],
  ['fs', 'copyFileSync cpSync renameSync', '复制选项、冲突和目标替换', host('links-copy'), host('synchronous')],
  ['fs', 'globSync', '目录排除、文件 URL、链接和循环', host('glob')],
  ['fs', 'link linkSync', '硬链接或系统拒绝的错误号', host('synchronous'), android('storage/HostFiles')],
  ['fs', 'lstatSync statSync readlink readlinkSync realpathSync symlink symlinkSync',
    '链接解析、路径边界及元数据', host('links-copy'), host('metadata')],
  ['fs', 'mkdirSync mkdtempDisposableSync mkdtempSync rmSync rmdirSync unlinkSync', '目录创建、自动清理和递归删除', host('synchronous'), android('Capacity')],
  ['fs', 'opendirSync readdirSync', '目录项、递归与关闭', host('file-streams'), host('synchronous')],
  ['fs', 'statfs statfsSync', '块数、inode 和整数类型', host('metadata'), host('synchronous')],
  ['fs', 'unwatchFile watch watchFile', '递归注册、变动、取消和关闭', host('watch'), android('storage/HostFiles')],
  ['http', 'setGlobalProxyFromEnv', '排除规则、认证、代理与目标双重验证', audit('http-exchange'), android('net/http/HttpProxy')],
  ['net', 'BoundSocket', '预留、接管、源端口和释放', host('bound-socket'), android('net/Socket'), android('net/Server')],
  ['perf_hooks', 'eventLoopUtilization', '累计与两次采样差值', script('histogram')],
  ['perf_hooks', 'importHistogram', '64 位计数、加权状态与跨端导出', audit('histograms'), script('histogram')],
  ['process', 'abort', '仅终止当前会话及退出码', android('Runtime')],
  ['process', 'allowedNodeEnvironmentFlags config', '启动选项和构建信息', script('process-state')],
  ['process', 'domain', '默认值、进入与退出、绑定和错误交付', script('process-state'), script('domain')],
  ['process', 'availableMemory cpuUsage resourceUsage threadCpuUsage', '数据来源、计数及差值', host('process-query'), android('process/ProcessAccess')],
  ['process', 'binding', '常量、类型、字节和错误表', script('bindings')],
  ['process', 'chdir loadEnvFile', '工作目录及环境隔离', host('synchronous'), android('bridge/HostCalls')],
  ['process', 'debugPort', '值域和赋值语义', script('debug-port')],
  ['process', 'exit reallyExit finalization', '退出事件、顺序及终止通知', exit('exit-19'), exit('immediate-11'), exit('finalization-17')],
  ['process', 'getegid geteuid getgid getgroups getuid', '宿主用户、组与应用归属', host('process-query'), android('process/ProcessAccess')],
  ['process', 'kill', '信号 0、监听和默认动作', exit('handled-33'), exit('terminate-143'), android('Runtime')],
  ['process', 'report', '标准流、授权卷、报告信号和异常终止', host('report-signal'), script('memory-report'), android('session/TerminationReport')],
  ['process', 'setSourceMapsEnabled', '映射开关和原文件栈位置', script('memory-source-maps'), audit('workspace'), android('Node')],
  ['process', 'setUncaughtExceptionCaptureCallback', '注册、冲突和错误交付', script('process-state'), exit('capture-23')],
  ['process', 'umask', '掩码与新建文件权限', host('metadata')],
  ['tls', 'CLIENT_RENEG_LIMIT CLIENT_RENEG_WINDOW DEFAULT_ECDH_CURVE', '默认值和系统握手能力', script('tls'), android('net/tls/TlsSocket')],
  ['tls', 'SecureContext createSecureContext', '配置、身份和服务端握手', script('tls'), android('net/tls/TlsServer')],
  ['tls', 'getCACertificates getCertificateCompressionAlgorithms setDefaultCACertificates', '来源、能力、更新与错误', script('tls'), android('net/tls/TlsSocket')],
  ['util', 'setTraceSigInt', '信号中断和堆栈', exit('interrupt-130'), android('Runtime')],
  ['util', 'transferableAbortController transferableAbortSignal', '信号转移、原因及多接收者', script('transfer'), script('event-target')],
]

function links(files) {
  return files.map(file => {
    assert.ok(fs.existsSync(path.resolve(__dirname, '../../..', file)), 'Missing review evidence ' + file)
    return '[' + path.basename(file, path.extname(file)) + '](../' + file + ')'
  }).join('、')
}

// 以本次变更前的设备快照为分母。将成功操作、仅错误分支和显式开启的字段分别标明。
function platformReview(results, release) {
  assert.equal(platform.version, initial.version)
  assert.equal(platform.platform, initial.platform)
  const checks = [
    ['平台兼容宏', ['constants.OPENSSL_VERSION_NUMBER', 'crypto.constants.OPENSSL_VERSION_NUMBER'], android('compat/NodeApi')],
    ['系统无此信号', ['constants.SIGINFO', 'os.constants.signals.SIGINFO'], script('signals'), android('compat/NodeApi')],
    ['仅错误分支', ['crypto.setEngine', 'process.execve'], script('platform'), audit('native')],
    ['仅错误分支', ['process.dlopen'], script('platform'), audit('addon'), android('Node')],
    ['会话内轮换', ['tls', 'https'].flatMap(name => ['getTicketKeys', 'setTicketKeys'].map(method =>
      name + '.Server.prototype.' + method)), script('ticket-keys'), audit('ticket-rotation'), android('net/tls/TlsServerSession')],
    ['会话内复用', ['tls.TLSSocket.prototype.getSession', 'tls.TLSSocket.prototype.setSession'],
      audit('tls-resume'), android('net/tls/TlsSession'), audit('tls-peer')],
    ['仅生命周期状态', ['tls.TLSSocket.prototype.getFinished', 'tls.TLSSocket.prototype.getPeerFinished'],
      script('tls-finished-state'), audit('native'), android('compat/NodeApi'), 'js/compat/tls-finished.mjs', device + 'net/tls/NodeTlsLoopback.kt'],
    ['可选发行信息', ['headersUrl', 'lts', 'sourceUrl'].map(key => 'process.release.' + key),
      audit('release'), android('compat/NodeApi'), android('Node')],
  ]
  const lookup = new Map()
  for (const [behavior, names, ...files] of checks) {
    for (const name of names) {
      assert.ok(!lookup.has(name), 'Repeated platform check ' + name)
      lookup.set(name, { behavior, files })
    }
  }
  const entries = {}
  const summary = {}
  const rows = []
  const totals = []
  const groups = [['missing', '顶层名称', 5], ['members', '成员路径', 8], ['namespaces', '子命名空间', 5]]
  for (const [key, label, count] of groups) {
    assert.equal(platform[key].length, count)
    let restored = 0
    let optional = 0
    for (const name of platform[key]) {
      const item = results[key][name]
      assert.ok(item && lookup.has(name), 'Unexpected platform API ' + name)
      const { behavior, files } = lookup.get(name)
      lookup.delete(name)
      const standard = item.status !== '缺少'
      const enabled = key === 'namespaces' ? !release.host.missing.includes(name) : standard
      if (key === 'namespaces') assert.equal(enabled, !release.memory.missing.includes(name), name)
      assert.equal(standard, !['系统无此信号', '可选发行信息'].includes(behavior), name)
      assert.equal(enabled, standard || behavior === '可选发行信息', name)
      if (standard) restored++
      else if (enabled) optional++
      entries[name] = { group: key, ...item, behavior, enabled, files }
      rows.push('| `' + name + '` | ' + behavior + ' | ' + item.reason + ' | ' + links(files) + ' |')
    }
    const missing = count - restored - optional
    summary[key] = { total: count, restored, optional, missing }
    totals.push('| ' + [label, count, restored, count - restored, optional, missing].join(' | ') + ' |')
  }
  assert.deepEqual([...lookup.keys()], [], 'Unmatched platform checks')
  const lines = [
    '## 本轮 18 个路径', '',
    '按[本轮起始名单](../js/test/audit/platform-initial.json)复核。默认和内存卷两种文件模式的名称结果一致。顶层与子命名空间分别计数，同一系统差异可能出现两次。', '',
    '| 分类 | 起点缺少 | 默认新增 | 默认仍缺 | 开启发行信息后另增 | 开启后仍缺 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |', ...totals, '',
    '默认新增中有 3 项仅支持平台禁用时的错误行为，另有 2 个 TLS Finished 方法只对齐未握手和销毁后的状态。握手成功后客户端与服务端均报告 ENOTSUP。客户端会话 Buffer 和服务端 48 字节标识只在当前脚本会话内生效，不能与桌面 Node.js 交换或跨进程使用。系统保管真实票据密钥。', '',
    '发行字段只在 `SessionOptions(useNodeReleaseMetadata = true)` 时按目标版本提供。实测值、信号别名和两种配置的清点见[设备快照](NODE_API_AUDIT.md)，双向握手见[测试记录](TESTING.md)。', '',
    '| API | 实际支持 | 支持条件或未对齐原因 | 主要用例 |', '| --- | --- | --- | --- |', ...rows,
  ]
  return { data: { summary, entries }, lines }
}

module.exports = function followup(top, members, release) {
  assert.equal(initial.version, top.initialVersion)
  assert.equal(initial.platform, top.initialPlatform)
  const prior = new Set(initial.limited)
  assert.equal(prior.size, 128)
  assert.equal(initial.limited.length, 128)
  const rows = []
  const coverage = {}
  for (const [module, keys, description, ...files] of checks) {
    const names = keys.split(' ').map(key => module + '.' + key)
    for (const name of names) {
      assert.ok(prior.delete(name), 'Unexpected or repeated limited API ' + name)
      const entry = top.entries[name]
      assert.ok(entry && entry.host !== '缺少' && entry.reason, 'Unreviewed API ' + name)
      coverage[name] = { ...entry, files }
    }
    rows.push('| ' + module + ' | ' + keys.split(' ').map(key => '`' + key + '`').join('、') +
      ' | ' + description + ' | ' + links(files) + ' |')
  }
  assert.deepEqual([...prior], [], 'Unreviewed limited APIs')
  const groups = [
    ['missing', '顶层名称', 12], ['members', '成员路径', 13], ['namespaces', '子命名空间', 6],
  ]
  const summary = []
  const details = []
  const results = {}
  const titles = new Set(initial.limited)
  for (const [key, label, count] of groups) {
    assert.equal(initial[key].length, count)
    const entries = {}
    let restored = 0
    details.push('', '### ' + label, '', '| API | 当前状态 | 支持条件或未对齐原因 |', '| --- | --- | --- |')
    for (const name of initial[key]) {
      assert.ok(!titles.has(name), 'Repeated starting API ' + name)
      titles.add(name)
      const item = key === 'missing' ? top.entries[name] : members.entries[name]
      assert.ok(item?.reason, 'Missing reason for ' + name)
      if (key === 'missing') {
        assert.equal(item.host === '缺少', item.memory === '缺少', 'Different export status ' + name)
      } else assert.equal(item.group, key)
      const status = item.host ?? item.status
      if (status !== '缺少') restored++
      entries[name] = { status, reason: item.reason }
      if (!platform[key].includes(name)) {
        details.push('| `' + name + '` | ' + status + ' | ' + item.reason + ' |')
      }
    }
    summary.push('| ' + [label, count, restored, count - restored].join(' | ') + ' |')
    results[key] = entries
  }
  const current = platformReview(results, release)
  const lines = [
    '# Node.js 剩余接口复核', '',
    ...current.lines, '', '## 原始 31 个缺项的累计结果', '',
    '按[上轮起始名单](../js/test/audit/review-initial.json)累计核对，表中采用默认 Android 身份。上面的 18 个路径已在此表中计数，后面逐项列出其余 13 个路径。', '',
    '| 分类 | 起点缺少 | 累计新增导出 | 默认仍缺 |', '| --- | ---: | ---: | ---: |', ...summary, '',
    '新增导出包含受限实现。身份与调度的验证见 ' + links([audit('process-control'), android('process/ProcessAccess')]) +
      '，握手见 ' + links([android('net/tls/TlsSocket'), android('net/tls/TlsServer'), android('net/tls/TlsTransport')]) +
      '，异常终止见 ' + links([android('session/TerminationReport')]) + '。',
    ...details, '', '## 原有的 128 个受限顶层 API', '',
    '每个名称只列一次。下表给出主要验证入口，逐项限制、数据归属和保留原因见[顶层复核](NODE_API_144.md)。具体运行结果见[测试记录](TESTING.md)。用例覆盖表中条件，不代表已验证全部参数、设备和系统版本。', '',
    '| 模块 | 受限名称 | 复核内容 | 主要用例 |', '| --- | --- | --- | --- |', ...rows,
  ]
  return { data: { ...results, platformReview: current.data, limited: coverage }, text: lines.join('\n') + '\n' }
}
