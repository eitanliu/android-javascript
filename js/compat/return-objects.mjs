import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 白名单按公开文档和声明中的类型编排。只观察工厂返回值，不枚举运行库私有键。
const symbols = 'hasRef ref unref [Symbol.dispose]'
const metrics = 'count countBigInt exceeds exceedsBigInt max maxBigInt mean min minBigInt percentile percentileBigInt percentiles percentilesBigInt reset stddev'
const events = 'addListener emit on once prependListener prependOnceListener removeListener off removeAllListeners setMaxListeners getMaxListeners listeners rawListeners listenerCount eventNames'
const session = events + ' close destroy goaway ping ref setLocalWindowSize setTimeout settings unref alpnProtocol closed connecting destroyed encrypted localSettings originSet pendingSettingsAck remoteSettings socket state type'
const stream = events + ' close priority setTimeout sendTrailers aborted bufferSize closed destroyed endAfterHeaders id pending rstCode sentHeaders sentInfoHeaders sentTrailers session state allowHalfOpen pipe compose ' +
  'readableAborted readable readableDidRead readableEncoding readableEnded readableFlowing readableHighWaterMark readableLength readableObjectMode errored read setEncoding pause resume isPaused unpipe unshift wrap push iterator map filter forEach toArray some find every flatMap drop take asIndexedPairs reduce destroy [Symbol.asyncIterator] [Symbol.asyncDispose] ' +
  'writable writableAborted writableEnded writableFinished writableHighWaterMark writableLength writableObjectMode writableCorked writableNeedDrain write setDefaultEncoding end cork uncork'

const families = {
  files: [
    ['node:fs/promises.FileHandle', 'fs.promises.open()', 'fd appendFile chmod chown close createReadStream createWriteStream datasync read readableWebStream readFile readLines readv stat sync truncate utimes write writeFile writev [Symbol.asyncDispose]'],
    ['node:fs.Dir', 'fs.promises.opendir()', 'path read readSync close closeSync [Symbol.asyncIterator] [Symbol.asyncDispose] [Symbol.dispose]'],
  ],
  timers: [
    ['node:timers.Timeout', 'timers.setTimeout()', symbols + ' close refresh [Symbol.toPrimitive]'],
    ['node:timers.Immediate', 'timers.setImmediate()', symbols],
    ['node:timers/promises.scheduler', 'timers.promises.scheduler', 'wait yield'],
  ],
  tests: [
    ['node:test.TestContext', 'test(name, t => …)', 'name fullName filePath tags passed error attempt workerId signal mock assert before beforeEach after afterEach diagnostic log plan runOnly skip todo test waitFor assert.callCount assert.called assert.fileSnapshot assert.lastCalledWith assert.nthCalledWith assert.snapshot'],
    ['node:test.SuiteContext', 'suite(name, s => …)', 'name fullName filePath passed attempt signal diagnostic log'],
    ['node:test.MockTracker', 'test.mock', 'fn getter method module property reset restoreAll setter timers'],
    ['node:test.MockFunctionContext', 'test.mock.fn().mock', 'calls callCount mockImplementation mockImplementationOnce resetCalls restore'],
    ['node:test.MockPropertyContext', 'test.mock.property().mock', 'accesses accessCount mockImplementation mockImplementationOnce resetAccesses restore'],
    ['node:test.MockTimers', 'test.mock.timers', 'enable reset [Symbol.dispose] tick runAll setTime'],
  ],
  histograms: [
    ['node:perf_hooks.Histogram', 'createHistogram().snapshot()', metrics + ' ccdf cdf cliffsD cohensD countAt diff export burnRate ksTest linearBuckets logBuckets mannWhitneyTest meanCI percentileCI percentilesAt qrde snapshot welchTest ewmaMean ewmaStddev ewmaErrorRate kurtosis resetCount skewness'],
    ['node:perf_hooks.RecordableHistogram', 'createHistogram()', metrics + ' add record recordDelta recordCorrected subtract'],
    ['node:perf_hooks.ELDHistogram', 'monitorEventLoopDelay()', metrics + ' disable enable [Symbol.dispose]'],
    ['node:perf_hooks.SlidingWindowHistogram', 'createSlidingWindowHistogram()', 'record reset snapshot'],
  ],
  http2: [
    ['node:http2.Http2Server', 'http2.createServer()', events + ' close [Symbol.asyncDispose] setTimeout updateSettings timeout listen address getConnections ref unref maxConnections connections listening'],
    ['node:http2.Http2Session', 'http2.connect() → Http2Session', session],
    ['node:http2.ClientHttp2Session', 'http2.connect()', session + ' request'],
    ['node:http2.ServerHttp2Session', 'http2.performServerHandshake()', session + ' altsvc origin server'],
    ['node:http2.Http2Stream', 'client.request() → Http2Stream', stream],
    ['node:http2.ClientHttp2Stream', 'client.request()', stream],
    ['node:http2.ServerHttp2Stream', "server.on('stream')", stream + ' additionalHeaders pushStream respond respondWithFD respondWithFile headersSent pushAllowed'],
  ],
}

export const returnObjectManifest = Object.entries(families).flatMap(([family, items]) =>
  items.flatMap(([owner, route, members]) => {
    const prefix = owner.endsWith('.scheduler') ? owner : owner + '.prototype'
    return [null, ...members.split(' ')].map(member => ({
      id: member === null ? owner : prefix + (member.startsWith('[') ? '' : '.') + member,
      owner, route, member, testId: 'behavior/returned-' + family,
      mode: family === 'files' || family === 'tests' ? 'memory' : 'default',
    }))
  }))

function recorder(require, members) {
  const rows = Object.create(null)
  function capture(owner, target) {
    const [module, type] = owner.split('.')
    const exported = Object.hasOwn(require(module), type)
    rows[owner] = { kind: 'instance', className: target.constructor?.name ?? null, exported, operation: 'factory' }
    const prefix = owner.endsWith('.scheduler') ? owner : owner + '.prototype'
    const ids = new Map()
    for (const member of members[owner]) {
      const id = prefix + (member.startsWith('[') ? '' : '.') + member
      ids.set(member, id)
      const field = member.startsWith('assert.') ? member.slice(7) : member
      const key = field.startsWith('[Symbol.') ? Symbol[field.slice(8, -1)] : field
      let receiver = field === member ? target : target.assert
      let level = 0
      while (receiver && receiver !== Object.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(receiver, key)
        if (descriptor) {
          rows[id] = {
            kind: descriptor.get ? 'getter' : typeof descriptor.value === 'function' ? 'method' : 'value',
            placement: level === 0 ? 'own' : level === 1 ? 'prototype' : 'inherited',
            enumerable: descriptor.enumerable, configurable: descriptor.configurable,
            writable: descriptor.writable ?? !!descriptor.set,
          }
          break
        }
        receiver = Object.getPrototypeOf(receiver)
        level++
      }
      rows[id] ??= { kind: 'missing', placement: 'missing' }
    }
    // 只有具体调用或读取后的断言已通过，才登记该成员的行为。
    return (...names) => {
      for (const name of names) {
        const item = rows[ids.get(name)]
        if (item && item.kind !== 'missing') item.operation = item.kind === 'method' ? 'call' : item.kind
      }
    }
  }
  return { rows, capture }
}

async function files(require, capture) {
  const assert = require('node:assert/strict')
  const { promises: fs } = require('node:fs')
  assert.equal(fs, require('node:fs/promises'))
  const folder = 'returned-files'
  await fs.mkdir(folder)
  try {
    const handle = await fs.open(folder + '/sample', 'w+')
    try {
      const mark = capture('node:fs/promises.FileHandle', handle)
      assert.ok(handle.fd >= 0)
      const write = await handle.write('abc')
      assert.equal(write.bytesWritten, 3)
      const read = await handle.read(Buffer.alloc(2), 0, 2, 1)
      assert.equal(read.buffer.toString(), 'bc')
      mark('fd', 'write', 'read')
      await handle.close()
      assert.equal(handle.fd, -1)
      mark('close')
    } finally {
      await handle.close()
    }
    const dir = await fs.opendir(folder)
    try {
      const mark = capture('node:fs.Dir', dir)
      assert.equal(dir.path, folder)
      assert.equal((await dir.read()).name, 'sample')
      assert.equal(await dir.read(), null)
      mark('path', 'read')
    } finally {
      await dir.close()
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
}

async function timers(require, capture) {
  const assert = require('node:assert/strict')
  const timers = require('node:timers')
  for (const [type, make] of [['Timeout', timers.setTimeout], ['Immediate', timers.setImmediate]]) {
    const handle = make(() => assert.fail('disposed timer ran'), 1000)
    const mark = capture('node:timers.' + type, handle)
    try {
      assert.equal(handle.unref().hasRef(), false)
      assert.equal(handle.ref().hasRef(), true)
      mark('unref', 'ref', 'hasRef')
    } finally {
      assert.equal(handle[Symbol.dispose](), undefined)
      mark('[Symbol.dispose]')
    }
  }
  const scheduler = require('node:timers/promises').scheduler
  assert.equal(timers.promises.scheduler, scheduler)
  const mark = capture('node:timers/promises.scheduler', scheduler)
  assert.equal(await scheduler.wait(1), undefined)
  assert.equal(await scheduler.yield(), undefined)
  mark('wait', 'yield')
}

async function tests(require, capture) {
  const assert = require('node:assert/strict')
  const { mock, run } = require('node:test')
  const tracker = capture('node:test.MockTracker', mock)
  capture('node:test.MockTimers', mock.timers)
  try {
    const fn = mock.fn(x => x + 1)
    const called = capture('node:test.MockFunctionContext', fn.mock)
    assert.equal(fn(5), 6)
    assert.equal(fn.mock.callCount(), 1)
    called('callCount')
    const box = { value: 0 }
    const field = mock.property(box, 'value', 3)
    const accessed = capture('node:test.MockPropertyContext', field.mock)
    assert.equal(box.value, 3)
    assert.equal(field.mock.accessCount(), 1)
    tracker('fn', 'property')
    accessed('accessCount')
    mock.restoreAll()
    assert.equal(box.value, 0)
    tracker('restoreAll')
  } finally {
    mock.restoreAll()
  }
  globalThis.captureReturnedContext = (name, value, title) => {
    const mark = capture('node:test.' + name, value)
    assert.equal(value.name, title)
    assert.equal(value.signal.aborted, false)
    mark('name', 'signal')
  }
  try {
    const passed = []
    for await (const { type, data } of run({ files: ['returned-context.cjs'], isolation: 'none' })) {
      if (type === 'test:fail') throw data.details.error
      if (type === 'test:pass') passed.push(data.name)
    }
    assert.deepEqual(passed, ['example', 'group'])
  } finally {
    delete globalThis.captureReturnedContext
  }
}

async function histograms(require, capture) {
  const assert = require('node:assert/strict')
  const hooks = require('node:perf_hooks')
  const histogram = hooks.createHistogram()
  const record = capture('node:perf_hooks.RecordableHistogram', histogram)
  histogram.record(3)
  histogram.record(5)
  assert.equal(histogram.count, 2)
  record('record', 'count')
  const frozen = histogram.snapshot()
  const snapshot = capture('node:perf_hooks.Histogram', frozen)
  histogram.record(7)
  assert.equal(frozen.count, 2)
  assert.equal(frozen.min, 3)
  assert.equal(frozen.max, 5)
  snapshot('count', 'min', 'max')
  const window = hooks.createSlidingWindowHistogram({ chunks: 2, recordsPerChunk: 4 })
  const rolling = capture('node:perf_hooks.SlidingWindowHistogram', window)
  window.record(9)
  assert.equal(window.snapshot().count, 1)
  rolling('record', 'snapshot')
  const loop = hooks.monitorEventLoopDelay()
  capture('node:perf_hooks.ELDHistogram', loop)
}

// 客户端和服务端只使用同一会话中的双工流，不监听端口，不进行地址解析。
async function http2(require, capture) {
  const assert = require('node:assert/strict')
  const http2 = require('node:http2')
  const { once } = require('node:events')
  const service = http2.createServer()
  capture('node:http2.Http2Server', service)
  const [a, b] = require('node:stream').duplexPair()
  const server = http2.performServerHandshake(a)
  const client = http2.connect('http://objects.test', { createConnection: () => b })
  try {
    const ready = once(server, 'stream')
    const request = client.request({ ':path': '/sample' })
    const [reply, headers] = await ready
    assert.equal(headers[':path'], '/sample')
    capture('node:http2.Http2Session', client)
    capture('node:http2.ClientHttp2Session', client)('request')
    capture('node:http2.ServerHttp2Session', server)
    capture('node:http2.Http2Stream', request)
    const input = capture('node:http2.ClientHttp2Stream', request)
    const output = capture('node:http2.ServerHttp2Stream', reply)
    assert.equal(request.session, client)
    assert.equal(reply.session, server)
    assert.equal(request.id, reply.id)
    assert.ok(request.id > 0)
    input('id', 'session')
    output('id', 'session')
    const response = once(request, 'response')
    const end = once(request, 'end')
    const body = []
    request.on('data', chunk => body.push(chunk))
    reply.resume()
    reply.respond({ ':status': 201 })
    reply.end('ok')
    assert.equal((await response)[0][':status'], 201)
    await end
    assert.equal(Buffer.concat(body).toString(), 'ok')
    output('respond', 'end')
  } finally {
    client.destroy()
    server.destroy()
    service.close()
    a.destroy()
    b.destroy()
  }
}

const collect = { files, timers, tests, histograms, http2 }
const contextSource = `const { test, suite } = require('node:test')
suite('group', s => {
  globalThis.captureReturnedContext('SuiteContext', s, 'group')
  test('example', t => globalThis.captureReturnedContext('TestContext', t, 'example'))
})`

export function returnedObjectCases() {
  return Object.entries(collect).map(([family, execute]) => {
    const id = 'behavior/returned-' + family
    const returnedObjects = returnObjectManifest.filter(item => item.testId === id)
    const members = Object.fromEntries(families[family].map(([owner, , list]) => [owner, list.split(' ')]))
    return {
      id, filename: id + '.cjs', category: 'structure', mode: returnedObjects[0].mode,
      modules: [...new Set(returnedObjects.map(item => item.owner.split('.')[0]))],
      returnedObjects, apis: returnedObjects.map(item => item.id), verifiedApis: [],
      fixtures: family === 'tests' ? [{ path: 'returned-context.cjs', base64: Buffer.from(contextSource).toString('base64') }] : [],
      source: 'const { rows, capture } = (' + recorder.toString() + ')(require,' + JSON.stringify(members) + ')\n' +
        'await (' + execute.toString() + ')(require, capture)\nreturn rows',
    }
  })
}

const labels = {
  PASS: '结构一致', DIFFERENCE: '结构差异', REFERENCE_UNAVAILABLE: '原生未测',
  TARGET_UNAVAILABLE: '目标未测', UNOBSERVED: '两端均未观察到',
}

function unpack(item) {
  if (!item) return { status: 'unavailable' }
  const { status, stdout, stderr, value, exitCode, returnType } = item
  if (status !== 'pass') return { status, reason: item.error?.message ?? item.reason }
  if (stdout || stderr || exitCode !== 0 || returnType !== 'object') {
    return { status: 'invalid', reason: '运行结果与探针输出协议不一致' }
  }
  try {
    const objects = JSON.parse(value)
    if (objects && typeof objects === 'object' && !Array.isArray(objects)) return { status, objects }
  } catch {}
  return { status: 'invalid', reason: '返回值不是有效的对象记录' }
}

function observation(item, data) {
  const entry = data?.[item.id]
  if (!entry || typeof entry !== 'object') return
  if (item.member === null) {
    if (entry.kind !== 'instance' || entry.operation !== 'factory' || typeof entry.exported !== 'boolean') return
    if (entry.className !== null && typeof entry.className !== 'string') return
    return entry
  }
  if (entry.kind === 'missing') return entry.placement === 'missing' && !entry.operation ? entry : undefined
  if (!['method', 'getter', 'value'].includes(entry.kind) || !['own', 'prototype', 'inherited'].includes(entry.placement)) return
  if (![entry.enumerable, entry.configurable, entry.writable].every(flag => typeof flag === 'boolean')) return
  if (entry.operation && entry.operation !== (entry.kind === 'method' ? 'call' : entry.kind)) return
  return entry
}

function compareItem(item, reference, target) {
  const differences = []
  let status
  let operation = null
  if (!reference) status = 'REFERENCE_UNAVAILABLE'
  else if (!target) status = 'TARGET_UNAVAILABLE'
  else if (reference.kind === 'missing' && target.kind === 'missing') status = 'UNOBSERVED'
  else {
    for (const key of ['kind', 'className', 'exported', 'placement', 'enumerable', 'configurable', 'writable']) {
      if (reference[key] !== target[key]) differences.push(key)
    }
    if (reference.operation && reference.operation === target.operation) operation = reference.operation
    status = differences.length ? 'DIFFERENCE' : 'PASS'
  }
  return { ...item, reference: reference ?? null, target: target ?? null, status, differences, operation }
}

function markdown(report) {
  const { summary, rows } = report
  const lines = [
    '# 工厂返回对象对照', '',
    '默认模式下从真实对象读取公开成员的属性描述符。此表独立于顶层 API 反射和常规行为通过率。',
    '类型行记录对象来源、实例类名和模块是否导出同名键。取得实例不能证明可以直接构造。',
    '结构一致只说明本次观察的描述符一致。操作列只列出两端实际执行并断言成功的调用或取值。',
    '不含实验流迭代接口。文件与测试文件使用内存卷，HTTP/2 使用内存双工流，在收到请求、发送响应前观察。', '',
    '| 观察项 | 结构一致 | 结构差异 | 原生未测 | 目标未测 | 两端均未观察到 | 方法或取值断言 |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    '| ' + [summary.total, ...Object.keys(labels).map(key => summary[key]), summary.operations].join(' | ') + ' |',
    '', '## 分项记录', '',
    '| 公开路径 | 实例来源 | 结论 | 原生 | 目标 | 差异字段 | 操作 | 样本 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  function describe(item) {
    if (!item) return '未测'
    if (item.kind === 'instance') return (item.className ?? '匿名') + (item.exported ? '，同名导出' : '，无同名导出')
    return item.kind === 'missing' ? '未观察到' : item.kind + ' / ' + item.placement
  }
  for (const row of rows) {
    const cells = [row.id, row.route, labels[row.status], describe(row.reference), describe(row.target),
      row.differences.join(', ') || '—', row.operation ?? '—', row.testId]
    lines.push('| ' + cells.join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}

// 两端结果必须按测试 ID 对齐，不能用相同函数名、另一种工厂或静态声明补充缺失的观察。
export async function writeReturnedObjects(directory, { tests, referenceResults, targetResults, metadata }) {
  const index = results => new Map((results ?? []).map(result => [result.id, unpack(result)]))
  const source = index(referenceResults)
  const device = index(targetResults)
  const rows = []
  const probes = []
  for (const test of tests) {
    if (!test.returnedObjects) continue
    const { id, mode, apis } = test
    const { objects: node, ...reference } = source.get(id) ?? unpack()
    const { objects: android, ...target } = device.get(id) ?? unpack()
    probes.push({ id, mode, apis, reference, target })
    for (const item of test.returnedObjects) {
      if (item.testId !== id || item.mode !== mode || !apis.includes(item.id)) throw Error('Invalid object probe ' + item.id)
      rows.push(compareItem(item, observation(item, node), observation(item, android)))
    }
  }
  const summary = {
    total: rows.length,
    ...Object.fromEntries(Object.keys(labels).map(key => [key, rows.filter(row => row.status === key).length])),
    operations: rows.filter(row => row.member && row.operation).length,
  }
  const report = { schemaVersion: 1, metadata, summary, probes, rows }
  await Promise.all([
    writeFile(join(directory, 'returned-objects.json'), JSON.stringify(report, null, 2) + '\n'),
    writeFile(join(directory, 'returned-objects.md'), markdown(report)),
  ])
  return report
}
