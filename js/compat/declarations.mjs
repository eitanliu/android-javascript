import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { globalOperation } from './global-members.mjs'
import { secondaryDeclarations } from './secondary-members.mjs'
import { cryptoDestination, declarationRole } from './declaration-roles.mjs'
import { declarationCondition } from './declaration-conditions.mjs'
import { memberCondition, memberDestination, promiseHookPaths } from './declaration-evidence.mjs'
import { processOptionDeclarations } from './process-option-cases.mjs'
import { testModuleMocksFlag, vmModulesFlag } from './protocol.mjs'

// 资料清单、运行时反射、单独的全局成员和条件入口分别计数。此模块不加载被测模块，也不执行用例。
const inputs = { globals: 'global-members.json', returned: 'returned-objects.json', iterators: 'iter-report.json' }
const categories = {
  registrationOnly: '仅检查模块注册状态', factoryResult: '已独立断言的工厂返回实例',
  ambientModule: '类型文件中的模块名',
  sameName: '默认反射同名', globalMember: '全局成员附表', returned: '返回对象附表',
  conditional: '条件入口', otherPath: '其他公开路径', tested: '资料原路径已有独立断言',
  factoryCandidate: '工厂或回调接收者候选',
  argumentDictionary: '调用方提供的参数字典', resultDictionary: '返回值数据结构',
  callback: '调用方提供的钩子', typeDeclaration: '仅类型资料', instance: '实例声明', unresolved: '待定位',
}
const outcomes = {
  registrationOnly: '本轮未执行',
  absent: '本次条件下两端均无该成员',
  platform: '双端已取值，存在平台差异',
  ambientModule: '模块声明，非全局字段',
  dataShape: '数据结构声明',
  callback: '运行时已触发调用方的回调',
  operation: '原路径有操作断言', value: '原路径仅取值', restricted: '仅拒绝或警告',
  factory: '取得实例', structure: '仅结构观察', linked: '仅关联用例', pending: '待验证',
}
const actions = new Set(['call', 'getter', 'setter', 'event', 'constructor'])
const checks = new Set([...actions, 'value', 'error', 'warning', 'factory', 'callback', 'absent'])
const moduleOf = id => id.split(/\.|\[/, 1)[0]
const alphabetical = object => Object.keys(object).sort()
const group = (values, key) => Object.fromEntries(Object.entries(Object.groupBy(values, key))
  .map(([name, rows]) => [name, rows.length]))
const statuses = row => [row.status, row.reference?.status, row.target?.status]
const passed = test => statuses(test).every(status => status?.toUpperCase() === 'PASS')
const eligible = test => test.category !== 'structure' && test.category !== 'boundary'
const cell = value => String(value).replace(/[&<>|`\r\n]/g, char => '&#' + char.charCodeAt(0) + ';')

// 这里仅列出经过逐项审阅、有独立断言的资料用例。必须同时核对计划中的路径、执行状态和两端结果。
// 不能因为其他用例的 apis 中包含相同名称，就把它当成已调用。
const reviewed = new Map([
  ...Object.entries(secondaryDeclarations),
  ...Object.entries(processOptionDeclarations),
  ['behavior/source-punycode-ucs2-roundtrip', {
    'node:punycode.ucs2.decode': 'call', 'node:punycode.ucs2.encode': 'call',
  }],
  ['behavior/source-util-extend-order', { 'node:util._extend': 'call' }],
  ['behavior/source-test-assert-register-context', { 'node:test.assert.register': 'call' }],
  ['behavior/source-test-snapshot-path-serialization', {
    'node:test.snapshot.setResolveSnapshotPath': 'call', 'node:test.snapshot.setDefaultSnapshotSerializers': 'call',
  }],
])
for (const mode of ['default', 'memory']) {
  reviewed.set('behavior/process-fds-' + mode, {
    'node:process.stdin.fd': 'value', 'node:process.stdout.fd': 'value', 'node:process.stderr.fd': 'value',
  })
}
for (const isolation of ['none', 'process']) {
  for (const only of [false, true]) {
    reviewed.set('behavior/source-test-run-only-' + isolation + '-' + only, {
      'node:test.TestContext.prototype.runOnly': 'call',
      'node:test.TestContext.prototype.tags': 'value',
      'node:test.TestContext.prototype.workerId': 'value',
    })
  }
}

// process IPC 成员只在经授权的 fork 脚本中可用。父端 ChildProcess 同名调用不能代替子端断言。
const ipcScripts = new Map([
  ['node:process.channel', ['child']],
  ['node:process.channel.ref', ['child']],
  ['node:process.channel.unref', ['child']],
  ['node:process.send', ['child']],
  ['node:process.connected', ['child', 'advanced']],
  ['node:process.disconnect', ['advanced']],
])

function testIndex(tests) {
  const index = new Map()
  const byId = new Map()
  for (const test of tests) {
    if (byId.has(test.id)) throw Error('重复用例 ' + test.id)
    byId.set(test.id, test)
    const explicit = new Set(test.verifiedApis)
    for (const path of new Set([...(test.apis ?? []), ...explicit])) {
      const source = reviewed.get(test.id)
      const vmOperation = test.flags?.includes(vmModulesFlag) && condition(path) === vmModulesFlag ?
        test.vmVerificationTypes?.[path] : undefined
      const declared = !condition(path) || test.flags?.includes(condition(path)) ? test.sourceVerificationTypes?.[path] : undefined
      const ipc = ipcScripts.get(path)
      const child = ipc && test.mode === 'fork' && test.category === 'integration' &&
        ipc.find(name => test.id === 'integration/fork-' + name)
      let operation = explicit.has(path) ? test.verificationTypes?.[path] :
        source && Object.hasOwn(source, path) ? source[path] : vmOperation ?? declared ?? null
      if (ipc) operation = child ? declared ?? null : null
      const item = {
        id: test.id, mode: test.mode ?? 'default', flags: test.flags ?? [],
        status: test.status, reference: test.reference?.status ?? null, target: test.target?.status ?? null,
        operation: operation ?? null, verified: checks.has(operation) && eligible(test) && passed(test),
      }
      if (test.verifiedBranches?.[path]) item.branch = test.verifiedBranches[path]
      if (test.category === 'platform' && test.status === 'PLATFORM_LIMITED' && declared === 'value' &&
          item.reference === 'pass' && item.target === 'pass') item.platformReason = test.platformReason
      if (child) item.receiver = { entry: child + '.cjs', role: 'ipc-child' }
      if (!index.has(path)) index.set(path, [])
      index.get(path).push(item)
    }
  }
  return { index, byId }
}

// 只登记逐条确认的命名空间关系。目标路径即使有通过证据，也不能作为原路径的操作证据。
const destinations = new Map([
  ['node:stream.push', 'node:stream.Readable.prototype.push'],
  ['node:stream.read', 'node:stream.Readable.prototype.read'],
  ['node:dns.Resolver.Resolver', 'node:dns.Resolver'],
  ['node:dns/promises.cancel', 'node:dns/promises.Resolver.prototype.cancel'],
  ['node:http.ClientRequest.prototype.destroy.destroyed', 'node:http.ClientRequest.prototype.destroyed'],
  ['node:net.BlockList.prototype.PRIVATE_RANGES', 'node:net.BlockList.PRIVATE_RANGES'],
  ['node:net.Server.prototype.listen.listen', 'node:net.Server.prototype.listen'],
  ['node:net.Socket.prototype.connect.connect', 'node:net.Socket.prototype.connect'],
  ['node:net.Socket.prototype.setKeepAlive.setKeepAlive', 'node:net.Socket.prototype.setKeepAlive'],
  ['node:readline.InterfaceConstructor', 'node:readline.Interface'],
  ['node:stream/web.from', 'node:stream/web.ReadableStream.from'],
  ['node:test.register', 'node:test.assert.register'],
  ['node:test.setDefaultSnapshotSerializers', 'node:test.snapshot.setDefaultSnapshotSerializers'],
  ['node:test.setResolveSnapshotPath', 'node:test.snapshot.setResolveSnapshotPath'],
  ['node:process.has', 'node:process.permission.has'],
  ['node:process.drop', 'node:process.permission.drop'],
])
// 保留原资料中的模块路径。另一个位置描述具体接收者，不能据此认定存在同名顶层导出。
for (const name of ['asyncWrapProviders', 'executionAsyncId', 'executionAsyncResource', 'triggerAsyncId']) {
  destinations.set('node:async_hooks.AsyncHook.prototype.' + name, 'node:async_hooks.' + name)
}
// 普通 Stats 没有纳秒字段。只有显式要求 bigint 的 BigIntStats 实例上能读取这些值。
for (const field of ['atimeNs', 'mtimeNs', 'ctimeNs', 'birthtimeNs']) {
  destinations.set('node:fs.Stats.prototype.' + field, 'node:fs.BigIntStats.prototype.' + field)
}
for (const field of ['bavail', 'bfree', 'blocks', 'bsize', 'ffree', 'files', 'frsize', 'type']) {
  destinations.set('node:fs.StatsFs.prototype.' + field, 'node:fs.StatFs.prototype.' + field)
}
for (const field of ['auth', 'hash', 'host', 'hostname', 'href', 'path', 'pathname', 'port', 'protocol', 'query', 'search', 'slashes']) {
  destinations.set('node:url.' + field, 'node:url.Url.prototype.' + field)
}
for (const field of ['categories', 'enabled', 'enable', 'disable']) {
  destinations.set('node:trace_events.' + field, 'node:trace_events.Tracing.prototype.' + field)
}
destinations.set('node:perf_hooks.PerformanceObserver.prototype.supportedEntryTypes', 'node:perf_hooks.PerformanceObserver.supportedEntryTypes')
for (const field of ['start', 'end', 'error', 'asyncStart', 'asyncEnd']) {
  destinations.set('node:diagnostics_channel.' + field, 'node:diagnostics_channel.TracingChannel.prototype.' + field)
}
for (const field of ['hardwareConcurrency', 'language', 'languages', 'locks', 'platform', 'userAgent']) {
  destinations.set('global.' + field, 'global.Navigator.prototype.' + field)
}
for (const field of ['addListener', 'emit', 'eventNames', 'getMaxListeners', 'listenerCount', 'off', 'on', 'once',
  'removeAllListeners', 'removeListener', 'setMaxListeners']) {
  destinations.set('global.NodeEventTarget.prototype.' + field, 'global.MessagePort.prototype.' + field)
}
for (const field of ['close', 'getCursorPos', 'getPrompt', 'pause', 'prompt', 'resume', 'setPrompt', 'write', 'line',
  'cursor', '[Symbol.asyncIterator]', '[Symbol.dispose]']) {
  const suffix = '.prototype' + (field.startsWith('[') ? field : '.' + field)
  destinations.set('node:readline.InterfaceConstructor' + suffix, 'node:readline.Interface' + suffix)
}
for (const name of ['cached_builtins', 'debug', 'inspector', 'ipv6', 'require_module', 'tls', 'tls_alpn', 'tls_ocsp',
  'tls_sni', 'typescript', 'uv']) {
  destinations.set('node:process.' + name, 'node:process.features.' + name)
}
for (const format of ['Gzip', 'Deflate', 'Brotli', 'Zstd']) {
  for (const verb of ['compress', 'decompress']) {
    for (const suffix of ['', 'Sync']) {
      const method = verb + format + suffix
      destinations.set('node:zlib.' + method, 'node:zlib/iter.' + method)
    }
  }
}

function destination(id, api) {
  // SlowBuffer() 实际返回 Buffer。仅在参考快照里存在同名 Buffer 自有方法时提供交叉位置。
  if (id.startsWith('node:buffer.SlowBuffer.prototype.') && !Object.hasOwn(api, id)) {
    const path = id.replace('node:buffer.SlowBuffer.', 'node:buffer.Buffer.')
    const entry = api[path]?.reference
    if (entry?.kind === 'function' && entry.inherited === false) return path
  }
  const member = memberDestination(id)
  if (member) return member
  if (id === 'node:net.connect.connect') return 'node:net.connect'
  if (id === 'node:net.createConnection.createConnection') return 'node:net.createConnection'
  if (id.startsWith('node:crypto.')) return cryptoDestination(id)
  const path = destinations.get(id)
  if (path) return path
  if (/^node:path\/(?:win32|posix)\.(?:win32|posix)\./.test(id)) {
    return id.replace(/^node:path\/(?:win32|posix)\./, 'node:path.')
  }
  if (id.startsWith('node:fs/promises.constants.')) return id.replace('node:fs/promises.', 'node:fs.')
}

// 仅划定可能的接收者。声明名不等于可直接构造的运行时类型，实际观察来自返回对象附表。
const factories = new Set([
  'node:fs.FSWatcher', 'node:fs.StatWatcher', 'node:fs.StatsFs', 'node:fs.StatFs', 'node:fs/promises.FileHandle',
  'node:timers.Timeout', 'node:timers.Immediate', 'node:async_hooks.RunScope', 'node:async_hooks.AsyncHook',
  'node:diagnostics_channel.TracingChannel', 'node:perf_hooks.PerformanceNodeTiming', 'node:perf_hooks.Histogram',
  'node:perf_hooks.RecordableHistogram', 'node:perf_hooks.SlidingWindowHistogram', 'node:perf_hooks.ELDHistogram',
  'node:http2.Http2Session', 'node:http2.ServerHttp2Session', 'node:http2.ClientHttp2Session',
  'node:http2.Http2Stream', 'node:http2.ServerHttp2Stream', 'node:http2.ClientHttp2Stream',
  'node:http2.Http2Server', 'node:http2.Http2SecureServer', 'node:test.TestsStream', 'node:test.TestContext',
  'node:test.SuiteContext', 'node:test.MockTracker', 'node:test.MockFunctionContext', 'node:test.MockPropertyContext',
  'node:test.MockTimers', 'node:test.MockModuleContext',
])

function category(id, declaration, facts) {
  if (facts.reflection) return 'sameName'
  if (facts.global) return 'globalMember'
  if (facts.returned.length) return 'returned'
  if (facts.condition) return 'conditional'
  if (facts.tests.some(item => item.verified && item.operation === 'callback')) return 'callback'
  if (/^node:stream\._(construct|destroy|final|flush|read|transform|write|writev)$/.test(id) ||
      /^node:v8\.(init|before|after|settled)$/.test(id)) return 'callback'
  if (facts.tests.some(item => item.verified && (actions.has(item.operation) || item.operation === 'value'))) return 'tested'
  if (facts.tests.some(item => item.verified && item.operation === 'factory')) return 'factoryResult'
  if (facts.crossPath) return 'otherPath'
  if (facts.role) return facts.role.category
  if (id === 'node:module.initialize' || /^node:async_hooks\.AsyncHook\.prototype\.(init|before|after|destroy|promiseResolve)$/.test(id)) {
    return 'callback'
  }
  if (factories.has(id.split('.prototype')[0])) return 'factoryCandidate'
  if (declaration.sources?.length && declaration.sources.every(file => file.startsWith('@types/'))) return 'typeDeclaration'
  if (id.includes('.prototype.')) return 'instance'
  return 'unresolved'
}

function condition(id) {
  if (/^node:process\.permission(?:\.|$)/.test(id)) return '--permission'
  if (/^global\.EventSource(?:\.|$)/.test(id)) return '--experimental-eventsource'
  if (/^global\.(?:Storage|localStorage|sessionStorage)(?:\.|$)/.test(id)) return '--experimental-webstorage'
  if (id === 'global.gc') return '--expose-gc'
  const flag = memberCondition(id)
  if (flag) return flag
  if (id.startsWith('node:stream/iter.') || id.startsWith('node:stream/iter[') ||
      destinations.get(id)?.startsWith('node:zlib/iter.')) return '--experimental-stream-iter'
  if (/^node:vm\.(?:SourceTextModule|SyntheticModule|Module)(?:\.|$)/.test(id)) return vmModulesFlag
  if (/^node:test\.(?:MockModuleContext|MockTracker\.prototype\.module)(?:\.|$)/.test(id)) {
    return testModuleMocksFlag
  }
}

function describeShape(row) {
  if (!row) return null
  return {
    status: row.status, differences: row.differences ?? [],
    referenceKind: row.reference?.kind ?? null, targetKind: row.target?.kind ?? null,
  }
}

function classify(operations, observed, linked) {
  if (operations.some(type => actions.has(type))) return 'operation'
  if (operations.includes('callback')) return 'callback'
  if (operations.includes('value')) return 'value'
  if (operations.includes('factory')) return 'factory'
  if (operations.some(type => type === 'error' || type === 'warning')) return 'restricted'
  if (operations.includes('absent')) return 'absent'
  if (observed) return 'structure'
  return linked ? 'linked' : 'pending'
}

function iteratorEvidence(item, byId) {
  if (!item) return null
  const tests = []
  for (const sample of item.tests ?? []) {
    const test = byId.get(sample.id)
    if (!test?.flags?.includes('--experimental-stream-iter') || test.iterVerificationTypes?.[item.id] !== sample.type) continue
    const verified = sample.verified === true && passed(test) && eligible(test)
    tests.push({ id: test.id, operation: sample.type, verified })
  }
  const structure = (item.structureSources ?? []).filter(id => {
    const test = byId.get(id)
    return test && passed(test) && test.iterVerificationTypes?.[item.id] === 'structure' &&
      test.flags?.includes('--experimental-stream-iter')
  })
  return { id: item.id, group: item.group, structure, tests }
}

function returnedEvidence(supplement, byId) {
  const result = new Map()
  const probes = new Map((supplement?.probes ?? []).map(probe => [probe.id, probe]))
  for (const item of supplement?.rows ?? []) {
    const test = probes.get(item.testId) ?? byId.get(item.testId)
    if (!test?.apis?.includes(item.id)) continue
    const complete = probes.has(item.testId)
      ? [test.reference, test.target].every(result => result?.status === 'pass')
      : passed(test) && eligible(test)
    // 同一接收者执行结果一致时，声明位置、构造名或描述符的差异仍单独保留。
    const comparable = item.status === 'PASS' || (item.status === 'DIFFERENCE' &&
      item.reference?.kind === item.target?.kind && item.reference?.kind !== 'missing' &&
      item.differences?.length > 0 && !item.differences.includes('kind'))
    const verified = comparable && !!item.operation && complete &&
      item.reference?.operation === item.operation && item.target?.operation === item.operation
    const row = {
      owner: item.owner, route: item.route, member: item.member, testId: item.testId, mode: item.mode,
      status: item.status, operation: item.operation ?? null, verified, differences: item.differences ?? [],
      reference: item.reference ?? null, target: item.target ?? null,
    }
    if (!result.has(item.id)) result.set(item.id, [])
    result.get(item.id).push(row)
  }
  return result
}

// 全局成员的 modulePaths 是其他模块中的同名位置，不代表对象身份或调用等价。
export function declarationReport(report, sources, supplements = {}) {
  // 原生 Promise 生命周期样本在系统引擎上只检查能力是否存在。保留边界关联，禁止作为方法通过。
  const hooks = (report.boundaries ?? [])
    .filter(test => test.id === 'boundary/v8.promiseHooks' && test.category === 'boundary' && test.apis?.includes('node:v8.promiseHooks'))
    .map(test => ({ ...test, apis: promiseHookPaths }))
  const { index, byId } = testIndex([...(report.tests ?? []), ...hooks])
  const globals = new Map((supplements.globals?.rows ?? []).map(row => [row.id, row]))
  const returned = returnedEvidence(supplements.returned, byId)
  const iterators = new Map((supplements.iterators?.rows ?? []).map(row => [row.id, iteratorEvidence(row, byId)]))
  const api = report.apis
  function evidenceFor(id) {
    const global = globals.get(id)
    const associated = index.get(id) ?? []
    // 按本批用例重新核对全局附表，排除旧档案、模块同名路径和未通过的操作。
    return !global ? associated : associated.map(item => {
      const operation = globalOperation(byId.get(item.id), id)
      const verified = !!operation && passed(byId.get(item.id)) && !!global.evidence?.some(sample =>
        sample.id === item.id && sample.operation === operation && sample.verified === true)
      return { ...item, operation, verified }
    })
  }
  const rows = alphabetical(sources.apis).map(id => {
    const declaration = sources.apis[id]
    const reflection = Object.hasOwn(api, id) ? describeShape(api[id]) : null
    const global = globals.get(id)
    const alternate = destination(id, api)
    const tests = evidenceFor(id)
    const role = (!reflection && declarationCondition(id, report, tests)) ||
      declarationRole(id, declaration, sources.modules)
    const facts = {
      ...(role && { role }),
      reflection, global: describeShape(global), modulePaths: global?.modulePaths ?? [],
      sourceRecord: report.sources?.[id] ?? null,
      condition: ipcScripts.has(id) ? 'fork (IPC child)' : condition(id) ?? role?.condition ?? null,
      iterator: iterators.get(id) ?? null,
      returned: returned.get(id) ?? [], tests,
      crossPath: alternate ? {
        id: alternate, reflection: describeShape(api[alternate]), global: describeShape(globals.get(alternate)),
        tests: evidenceFor(alternate),
        iterator: iterators.get(alternate) ?? null, returned: returned.get(alternate) ?? [],
      } : null,
    }
    const evidence = [...tests, ...facts.returned, ...(facts.iterator?.tests ?? [])]
    const operations = evidence.filter(row => row.verified).map(row => row.operation)
    if (facts.crossPath) {
      const { tests, iterator, reflection } = facts.crossPath
      const instances = facts.crossPath.returned
      const samples = [...tests, ...(iterator?.tests ?? []), ...instances]
      const observed = instances.some(row => ['PASS', 'DIFFERENCE'].includes(row.status))
      facts.crossPath.outcome = classify(samples.filter(row => row.verified).map(row => row.operation),
        observed || !!reflection || !!facts.crossPath.global || !!iterator?.structure.length, samples.length > 0)
    }
    const observed = !!reflection || !!global || !!facts.iterator?.structure.length ||
      facts.returned.some(item => ['PASS', 'DIFFERENCE'].includes(item.status))
    const kind = category(id, declaration, facts)
    const dictionary = kind === 'argumentDictionary' || kind === 'resultDictionary'
    const outcome = kind === 'ambientModule' || kind === 'registrationOnly' ? kind : dictionary ? 'dataShape' :
      !operations.length && tests.some(item => item.platformReason) ? 'platform' :
      classify(operations, observed, tests.length > 0)
    return {
      id, module: moduleOf(id), declaration, category: kind, ...facts,
      outcome,
    }
  })
  const reflectionOnly = alphabetical(api).filter(id => !Object.hasOwn(sources.apis, id)).map(id => ({
    id, module: moduleOf(id), reflection: describeShape(api[id]), tests: index.get(id) ?? [],
  }))
  const difference = rows.filter(row => !row.reflection)
  const exact = rows.filter(row => row.reflection)
  return {
    schemaVersion: 1, metadata: report.metadata,
    summary: {
      declarations: rows.length, reflection: Object.keys(api).length, sameName: exact.length,
      sourceOnly: difference.length, reflectionOnly: reflectionOnly.length,
      modules: Object.keys(sources.modules ?? {}).length, events: Object.keys(sources.events ?? {}).length,
      byCategory: group(difference, row => row.category), byOutcome: group(difference, row => row.outcome),
      byCrossPathOutcome: group(difference.filter(row => row.crossPath), row => row.crossPath.outcome),
      associated: difference.filter(row => row.tests.length).length,
      byKind: group(difference, row => row.declaration.kind),
      returnedStatus: group(difference.flatMap(row => row.returned), item => item.status),
      sameNameStatus: group(exact, row => row.reflection.status),
    },
    modules: sources.modules ?? {}, events: sources.events ?? {}, rows, reflectionOnly,
  }
}

function declarationsCsv(data) {
  const fields = ['section', 'id', 'module', 'kind', 'category', 'outcome', 'condition', 'declaration', 'sourceRecord',
    'reflection', 'global', 'modulePaths', 'returned', 'iterator', 'tests', 'crossPath', 'role']
  const quote = field => {
    const value = field == null ? '' : typeof field === 'string' ? field : JSON.stringify(field)
    return '"' + value.replaceAll('"', '""') + '"'
  }
  const lines = [fields.map(quote).join(',')]
  function append(section, row) {
    const record = { section, kind: row.declaration?.kind, ...row }
    lines.push(fields.map(key => quote(record[key])).join(','))
  }
  for (const row of data.rows) append(row.reflection ? 'sameName' : 'sourceOnly', row)
  for (const row of data.reflectionOnly) append('reflectionOnly', row)
  for (const section of ['modules', 'events']) {
    for (const id of alphabetical(data[section])) append(section, { id, module: moduleOf(id), declaration: data[section][id] })
  }
  return lines.join('\r\n') + '\r\n'
}

function declarationsMarkdown(data) {
  const { summary, metadata, rows } = data
  const difference = rows.filter(row => !row.reflection)
  const lines = [
    '# 文档与类型声明逐项核对', '',
    '[完整 JSON](declarations.json) · [逐项 CSV](declarations.csv) · [默认运行时报告](compatibility.json)', '',
    '参考版本 ' + cell(metadata.referenceVersion) + '，目标版本 ' + cell(metadata.targetVersion) + '。' +
      (metadata.selection?.length ? '本次只运行筛选后的用例。' : ''), '',
    '默认公开路径仍为 ' + summary.reflection + ' 项。资料中有 ' + summary.declarations + ' 条 API 声明，' +
      summary.sameName + ' 条与默认路径同名，' + summary.sourceOnly + ' 条未直接对应。默认清单另有 ' +
      summary.reflectionOnly + ' 条路径没有同名声明。模块 ' + summary.modules + ' 条与事件 ' + summary.events +
      ' 条单独列在 JSON 和 CSV 中。', '',
    '同名只表示路径相同。默认形状结论、平台限制、实测操作各自记录。其他路径的证据不传递给原声明。' +
      '全局成员附表中的模块位置仅供检索。工厂取得实例不证明类可以直接构造。', '',
    '资料差集中有 ' + summary.associated + ' 条路径关联到常规用例，其中可能包含仅按名称关联的记录。' +
      '全局成员和返回对象附表另列。', '',
    '## 未直接对应的资料', '', '| 类别 | 数量 |', '| --- | ---: |',
  ]
  for (const [key, label] of Object.entries(categories)) {
    if (key !== 'sameName') lines.push('| ' + label + ' | ' + (summary.byCategory[key] ?? 0) + ' |')
  }
  lines.push('', '| 原路径证据 | 数量 |', '| --- | ---: |')
  for (const [key, label] of Object.entries(outcomes)) lines.push('| ' + label + ' | ' + (summary.byOutcome[key] ?? 0) + ' |')
  lines.push('', '## 其他路径的证据', '',
    '这里按原声明计数。同一目标可能对应多个声明，不能加到本批已验证路径数中。', '',
    '| 其他位置的核验结果 | 涉及声明数 |', '| --- | ---: |')
  for (const [key, count] of Object.entries(summary.byCrossPathOutcome)) lines.push('| ' + outcomes[key] + ' | ' + count + ' |')
  lines.push('', '## 附表来源', '')
  for (const [name, input] of Object.entries(data.inputs)) {
    const label = input.status === 'used' ? '[' + input.file + '](' + input.file + ')' :
      input.file + (input.status === 'missing' ? ' 未提供' : ' 与本轮元数据不符')
    const counts = input.scope
    lines.push('- ' + label + (counts ? ' 共 ' + counts.total + ' 条，资料差集同名 ' + counts.sourceOnly +
      ' 条，资料与默认反射均同名 ' + counts.sameName + ' 条，其他路径 ' + counts.crossPath +
      ' 条，无声明对应 ' + counts.unmapped + ' 条。' : ''))
  }
  lines.push('', '## 按模块核对', '',
    '未取得证据的条目仍需确认版本、启动条件、类型归属或真实接收者。未直接对应不表示 Android 缺失。', '')
  for (const [name, groupRows] of Object.entries(Object.groupBy(difference, row => row.module))) {
    lines.push('### ' + cell(name) + '（' + groupRows.length + '）', '',
      '| 资料路径 | 类型 | 类别 | 原路径证据 | 条件或其他位置 |', '| --- | --- | --- | --- | --- |')
    for (const row of groupRows) {
      const alternate = row.crossPath && row.crossPath.id + '（' + outcomes[row.crossPath.outcome] + '）'
      const routes = row.returned.map(item => item.route + '（' + item.status + '）')
      const role = row.role && row.role.route + (row.role.optional ? '（类型可选字段）' : '')
      const positions = [row.condition, alternate, role, ...new Set(routes)].filter(Boolean)
      lines.push('| ' + [row.id, row.declaration.kind, categories[row.category], outcomes[row.outcome],
        positions.join('、') || '—'].map(cell).join(' | ') + ' |')
    }
    lines.push('')
  }
  return lines.join('\n')
}

// 附表由同一轮控制器先写入。历史报告允许缺少附表；存在但损坏的文件不能默默忽略。
export async function writeDeclarations(directory, report, sources) {
  await mkdir(directory, { recursive: true })
  const supplements = {}
  const inputsUsed = {}
  for (const [name, file] of Object.entries(inputs)) {
    const input = inputsUsed[name] = { file, status: 'missing' }
    const source = await readFile(join(directory, file), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (source === undefined) continue
    const data = JSON.parse(source)
    if (!Array.isArray(data.rows)) throw Error('无效的附表 ' + file)
    const mismatch = ['referenceVersion', 'targetVersion', 'platform', 'arch', 'sdk', 'generatedAt'].some(field =>
      data.metadata?.[field] !== undefined && data.metadata[field] !== report.metadata[field])
    if (mismatch || !data.metadata?.referenceVersion || !data.metadata?.targetVersion) {
      input.status = 'incompatible'
      continue
    }
    supplements[name] = data
    input.status = 'used'
  }
  const data = { ...declarationReport(report, sources, supplements), inputs: inputsUsed }
  const declarations = new Map(data.rows.map(row => [row.id, row]))
  const related = new Set(data.rows.filter(row => row.crossPath).map(row => row.crossPath.id))
  for (const [name, supplement] of Object.entries(supplements)) {
    const scope = { total: supplement.rows.length, sourceOnly: 0, sameName: 0, crossPath: 0, unmapped: 0 }
    for (const { id } of supplement.rows) {
      const entry = declarations.get(id)
      if (entry) scope[entry.reflection ? 'sameName' : 'sourceOnly']++
      else scope[related.has(id) ? 'crossPath' : 'unmapped']++
    }
    inputsUsed[name].scope = scope
  }
  await Promise.all([
    writeFile(join(directory, 'declarations.json'), JSON.stringify(data, null, 2) + '\n'),
    writeFile(join(directory, 'declarations.csv'), declarationsCsv(data)),
    writeFile(join(directory, 'declarations.md'), declarationsMarkdown(data)),
  ])
  return data
}
