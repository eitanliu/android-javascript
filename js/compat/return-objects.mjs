import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { connectionEndpoint } from './connection-endpoint.mjs'
import { inspectFileMembers } from './file-members.mjs'
import { networkCollectors, networkFamilies } from './return-network.mjs'
import { reporters } from './return-reporters.mjs'
import { secureLimit } from './return-secure-limit.mjs'
import { collectStreamEvents, streamEventFamily } from './return-stream-events.mjs'

// 白名单按公开文档和声明中的类型编排。只观察工厂返回值，不枚举运行库私有键。
const symbols = 'hasRef ref unref [Symbol.dispose]'
const metrics = 'count countBigInt exceeds exceedsBigInt max maxBigInt mean min minBigInt percentile percentileBigInt percentiles percentilesBigInt reset stddev'
const events = 'addListener emit on once prependListener prependOnceListener removeListener off removeAllListeners setMaxListeners getMaxListeners listeners rawListeners listenerCount eventNames'
const statFields = 'bavail bfree blocks bsize ffree files frsize type'
const serverMembers = events + ' close [Symbol.asyncDispose] setTimeout updateSettings timeout listen address getConnections ref unref connections listening'
const session = events + ' close destroy goaway ping ref setLocalWindowSize setTimeout settings unref alpnProtocol closed connecting destroyed encrypted localSettings originSet pendingSettingsAck remoteSettings socket state type'
const streamMembers = 'readableAborted readable readableDidRead readableEncoding readableEnded readableFlowing readableHighWaterMark readableLength readableObjectMode errored read setEncoding pause resume isPaused unpipe unshift wrap push iterator map filter forEach toArray some find every flatMap drop take asIndexedPairs reduce destroy [Symbol.asyncIterator] [Symbol.asyncDispose] ' +
  'writable writableAborted writableEnded writableFinished writableHighWaterMark writableLength writableObjectMode writableCorked writableNeedDrain write setDefaultEncoding end cork uncork'
const stream = events + ' close priority setTimeout sendTrailers aborted bufferSize closed destroyed endAfterHeaders id pending rstCode sentHeaders sentInfoHeaders sentTrailers session state allowHalfOpen pipe compose ' + streamMembers
const reporter = events + ' closed destroyed allowHalfOpen pipe compose ' + streamMembers

const statNumbers = 'dev mode nlink uid gid rdev blksize ino size blocks atimeMs mtimeMs ctimeMs birthtimeMs'
const families = {
  reporters: [
    ['node:test/reporters.spec', 'spec() → SpecReporter', reporter],
    ['node:test/reporters.lcov', 'new lcov() → LcovReporter', reporter],
  ],
  'stream-events': streamEventFamily,
  files: [
    ['node:fs/promises.FileHandle', 'fs.promises.open()', 'fd appendFile chmod chown close createReadStream createWriteStream datasync read readableWebStream readFile readLines readv stat sync truncate utimes write writeFile writev [Symbol.asyncDispose]'],
    ['node:fs.Dir', 'fs.promises.opendir()', 'path read readSync close closeSync [Symbol.asyncIterator] [Symbol.asyncDispose] [Symbol.dispose]'],
    ['node:fs.Dirent', 'fs.promises.readdir(path, { withFileTypes: true })', 'name parentPath'],
    ['node:fs.Stats', 'fs.promises.stat()', statNumbers],
    ['node:fs.BigIntStats', 'fs.promises.stat(path, { bigint: true })', statNumbers + ' atimeNs mtimeNs ctimeNs birthtimeNs'],
    ['node:fs.ReadStream', 'fs.createReadStream()', 'path bytesRead'],
    ['node:fs.WriteStream', 'fs.createWriteStream()', 'path bytesWritten'],
  ],
  watchers: [
    ['node:fs.FSWatcher', 'fs.watch()', events + ' ref unref close'],
    ['node:fs.StatWatcher', 'fs.watchFile()', events + ' ref unref'],
    ['node:fs.StatFs', 'fs.statfsSync()', statFields],
    ['node:fs.StatsFs', 'fs.statfsSync() → StatFs（类型声明别名）', statFields],
  ],
  hooks: [
    ['node:async_hooks.AsyncHook', 'async_hooks.createHook()', 'enable disable asyncWrapProviders executionAsyncId executionAsyncResource triggerAsyncId'],
    ['node:async_hooks.RunScope', 'storage.withScope()', 'dispose'],
    ['node:diagnostics_channel.TracingChannel', 'diagnostics_channel.tracingChannel()', 'start end asyncStart asyncEnd error hasSubscribers subscribe unsubscribe traceCallback tracePromise traceSync'],
  ],
  messaging: [
    ['global.MessageChannel', 'new globalThis.MessageChannel()', 'port1 port2'],
    ['global.NodeEventTarget', 'MessageChannel.port1 → MessagePort 继承 NodeEventTarget', ''],
  ],
  locks: [
    ['node:worker_threads.locks.LockManager', 'worker_threads.locks', 'request query'],
    ['node:worker_threads.locks.Lock', 'worker_threads.locks.request(name, callback) → callback(lock)', 'name mode'],
  ],
  ...networkFamilies,
  timing: [
    ['node:perf_hooks.PerformanceNodeTiming', 'performance.nodeTiming', 'bootstrapComplete duration entryType environment idleTime loopExit loopStart name nodeStart startTime toJSON uvMetricsInfo uvMetricsInfoBigInt v8Start'],
  ],
  secure: [
    ['node:http2.Http2SecureServer', 'http2.createSecureServer()', serverMembers + ' addContext getTicketKeys setSecureContext setTicketKeys'],
  ],
  'secure-limit': [
    ['node:http2.Http2SecureServer', 'TLS 回环监听，先触发 drop 再恢复 HTTP/2 请求', 'maxConnections'],
  ],
  timers: [
    ['node:timers.Timeout', 'timers.setTimeout()', symbols + ' close refresh [Symbol.toPrimitive]'],
    ['node:timers.Immediate', 'timers.setImmediate()', symbols],
    ['node:timers/promises.scheduler', 'timers.promises.scheduler', 'wait yield'],
  ],
  tests: [
    ['node:test.TestsStream', 'test.run()', events + ' asIndexedPairs closed compose destroy destroyed drop errored every filter find flatMap forEach isPaused iterator map pause pipe push read readable readableAborted readableDidRead readableEncoding readableEnded readableFlowing readableHighWaterMark readableLength readableObjectMode reduce resume setEncoding some take toArray unpipe unshift wrap [Symbol.asyncIterator] [Symbol.asyncDispose]'],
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
  'http2-limit': [
    ['node:http2.Http2Server', 'http2.createServer()，会话内管道拒绝连接后恢复 HTTP/2 请求', serverMembers + ' maxConnections'],
  ],
  http2: [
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
    const names = members.split(' ').filter(Boolean)
    // 安全服务器的工厂行由未监听的常规样本记录，独立回环只补连接上限。
    if (family !== 'secure-limit') names.unshift(null)
    return names.map(member => ({
      id: member === null ? owner : prefix + (member.startsWith('[') ? '' : '.') + member,
      owner, route, member, testId: 'behavior/returned-' + family,
      mode: family === 'secure-limit' ? 'http2-limit-loopback' :
        family === 'tcp-family' ? 'tcp-family-loopback' : family === 'terminal' ? 'pty' :
        ['files', 'tests', 'watchers', 'connection-limit', 'http2-limit'].includes(family) ? 'memory' : 'default',
    }))
  }))

function recorder(require, members) {
  const rows = Object.create(null)
  function capture(owner, target) {
    if (members[owner].includes(null)) {
      const [module, ...path] = owner.split('.')
      const namespace = module === 'global' ? globalThis : require(module)
      const parent = path.slice(0, -1).reduce((object, key) => object[key], namespace)
      const exported = Object.hasOwn(parent, path.at(-1))
      rows[owner] = { kind: 'instance', className: target.constructor?.name ?? null, exported, operation: 'factory' }
    }
    const prefix = owner.endsWith('.scheduler') ? owner : owner + '.prototype'
    const ids = new Map()
    for (const member of members[owner]) {
      if (member === null) continue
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

async function files(require, capture, inspectMembers) {
  const assert = require('node:assert/strict')
  const { promises: fs } = require('node:fs')
  assert.equal(fs, require('node:fs/promises'))
  await inspectMembers(require, capture)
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

// 只观察本次用例创建的文件。两种监听方式均在删除临时目录前释放，不登记外部路径。
async function watchers(require, capture) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  function listeners(watch, mark) {
    const key = Symbol('local')
    const calls = []
    const first = () => calls.push(1)
    const second = () => calls.push(2)
    const last = () => calls.push(3)
    const limit = watch.getMaxListeners()
    assert.equal(watch.setMaxListeners(12), watch)
    assert.equal(watch.getMaxListeners(), 12)
    watch.setMaxListeners(limit)
    assert.equal(watch.on(key, last), watch)
    assert.equal(watch.prependListener(key, second), watch)
    assert.equal(watch.prependOnceListener(key, first), watch)
    assert.equal(watch.once(key, first), watch)
    assert.equal(watch.addListener(key, last), watch)
    assert.ok(watch.eventNames().includes(key))
    assert.equal(watch.listenerCount(key), 5)
    assert.deepEqual(watch.listeners(key), [first, second, last, first, last])
    assert.equal(watch.rawListeners(key)[0].listener, first)
    assert.equal(watch.emit(key), true)
    assert.deepEqual(calls, [1, 2, 3, 1, 3])
    assert.equal(watch.off(key, second), watch)
    assert.equal(watch.removeListener(key, last), watch)
    assert.deepEqual(watch.listeners(key), [last])
    assert.equal(watch.removeAllListeners(key), watch)
    assert.equal(watch.emit(key), false)
    mark('addListener', 'emit', 'on', 'once', 'prependListener', 'prependOnceListener', 'removeListener', 'off',
      'removeAllListeners', 'setMaxListeners', 'getMaxListeners', 'listeners', 'rawListeners', 'listenerCount', 'eventNames')
  }
  const root = 'returned-watch'
  const file = root + '/item'
  fs.mkdirSync(root)
  try {
    fs.writeFileSync(file, 'sample')
    const volume = fs.statfsSync(root)
    const fields = capture('node:fs.StatFs', volume)
    capture('node:fs.StatsFs', volume)
    assert.ok(Number.isSafeInteger(volume.bsize) && volume.bsize > 0)
    assert.ok(Number.isSafeInteger(volume.blocks) && volume.blocks >= 0)
    const keys = ['bavail', 'bfree', 'blocks', 'bsize', 'ffree', 'files', 'frsize', 'type']
    for (const key of keys) assert.ok(Number.isInteger(volume[key]), key)
    assert.ok(volume.bavail <= volume.bfree && volume.bfree <= volume.blocks)
    fields(...keys)
    const watch = fs.watch(file, { persistent: false })
    try {
      const mark = capture('node:fs.FSWatcher', watch)
      listeners(watch, mark)
      assert.equal(watch.ref(), watch)
      assert.equal(watch.unref(), watch)
      mark('ref', 'unref')
      const closed = new Promise(resolve => watch.once('close', resolve))
      watch.close()
      await closed
      mark('close')
    } finally {
      watch.close()
    }
    const listener = () => {}
    const stat = fs.watchFile(file, { persistent: false }, listener)
    try {
      const mark = capture('node:fs.StatWatcher', stat)
      listeners(stat, mark)
      assert.equal(stat.ref(), stat)
      assert.equal(stat.unref(), stat)
      assert.ok(stat.listeners('change').includes(listener))
      mark('ref', 'unref', 'listeners')
    } finally {
      fs.unwatchFile(file, listener)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

async function hooks(require, capture) {
  const assert = require('node:assert/strict')
  const api = require('node:async_hooks')
  const ids = []
  const hook = api.createHook({ init(id, type) { if (type === 'returned-object') ids.push(id) } })
  const monitor = capture('node:async_hooks.AsyncHook', hook)
  try {
    assert.equal(hook.enable(), hook)
    const resource = new api.AsyncResource('returned-object')
    assert.deepEqual(ids, [resource.asyncId()])
    resource.emitDestroy()
    monitor('enable')
  } finally {
    assert.equal(hook.disable(), hook)
  }
  new api.AsyncResource('returned-object').emitDestroy()
  assert.equal(ids.length, 1)
  monitor('disable')
  const storage = new api.AsyncLocalStorage()
  const scope = storage.withScope(42)
  const binding = capture('node:async_hooks.RunScope', scope)
  assert.equal(storage.getStore(), 42)
  scope.dispose()
  assert.equal(storage.getStore(), undefined)
  binding('dispose')
  const channels = require('node:diagnostics_channel')
  const trace = channels.tracingChannel('returned-object')
  const diagnostic = capture('node:diagnostics_channel.TracingChannel', trace)
  const calls = []
  const phases = ['start', 'end', 'asyncStart', 'asyncEnd', 'error']
  const listener = {}
  for (const phase of phases) {
    assert.equal(Object.hasOwn(channels, phase), false)
    assert.equal(trace[phase], channels.channel('tracing:returned-object:' + phase))
    listener[phase] = () => calls.push(phase)
  }
  trace.subscribe(listener)
  try {
    assert.equal(trace.hasSubscribers, true)
    assert.equal(await trace.tracePromise(async () => 3), 3)
    assert.deepEqual(calls.splice(0), ['start', 'end', 'asyncStart', 'asyncEnd'])
    const context = {}
    assert.equal(trace.traceSync(x => x + 1, context, null, 3), 4)
    assert.equal(context.result, 4)
    assert.deepEqual(calls.splice(0), ['start', 'end'])
    const error = Error('trace failure')
    assert.throws(() => trace.traceSync(() => { throw error }, context), value => value === error)
    assert.equal(context.error, error)
    assert.deepEqual(calls.splice(0), ['start', 'error', 'end'])
    trace.traceCallback((value, done) => done(null, value), -1, {}, null, 5, (err, result) => {
      assert.equal(err, null)
      assert.equal(result, 5)
      calls.push('callback')
    })
    assert.deepEqual(calls, ['start', 'asyncStart', 'callback', 'asyncEnd', 'end'])
    diagnostic('subscribe', 'tracePromise', 'traceSync', 'traceCallback', ...phases)
  } finally {
    trace.unsubscribe(listener)
  }
  assert.equal(trace.hasSubscribers, false)
  diagnostic('hasSubscribers', 'unsubscribe')
}

function messaging(require, capture) {
  const assert = require('node:assert/strict')
  const channel = new globalThis.MessageChannel()
  const mark = capture('global.MessageChannel', channel)
  try {
    assert.notEqual(channel.port1, channel.port2)
    assert.equal(Object.hasOwn(globalThis, 'NodeEventTarget'), false)
    for (const port of [channel.port1, channel.port2]) {
      assert.ok(port instanceof globalThis.MessagePort)
      const parent = Object.getPrototypeOf(globalThis.MessagePort.prototype)
      assert.equal(parent.constructor.name, 'NodeEventTarget')
      assert.ok(parent.isPrototypeOf(port))
    }
    capture('global.NodeEventTarget', channel.port1)
    mark('port1', 'port2')
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
}

async function locks(require, capture) {
  const assert = require('node:assert/strict')
  const manager = require('node:worker_threads').locks
  assert.equal(manager, globalThis.navigator.locks)
  assert.equal(manager.constructor.name, 'LockManager')
  assert.equal(Object.hasOwn(manager, 'LockManager'), false)
  assert.equal(Object.hasOwn(manager, 'Lock'), false)
  const mark = capture('node:worker_threads.locks.LockManager', manager)
  const name = 'returned-lock'
  const result = await manager.request(name, { mode: 'shared' }, async lock => {
    const fields = capture('node:worker_threads.locks.Lock', lock)
    assert.equal(lock.constructor.name, 'Lock')
    assert.equal(lock.name, name)
    assert.equal(lock.mode, 'shared')
    const held = (await manager.query()).held.filter(item => item.name === name)
    assert.deepEqual(held.map(item => item.mode), ['shared'])
    fields('name', 'mode')
    return lock.name
  })
  assert.equal(result, name)
  assert.equal((await manager.query()).held.some(item => item.name === name), false)
  mark('request', 'query')
}

function timing(require, capture) {
  const assert = require('node:assert/strict')
  const entry = require('node:perf_hooks').performance.nodeTiming
  const mark = capture('node:perf_hooks.PerformanceNodeTiming', entry)
  assert.equal(entry.name, 'node')
  assert.equal(entry.entryType, 'node')
  assert.equal(entry.startTime, 0)
  assert.equal(entry.toJSON().name, entry.name)
  mark('name', 'entryType', 'startTime', 'toJSON')
}

// 只创建未监听的服务器，不设证书、不建立 TLS 连接，不调用票据与上下文设置方法。
function secure(require, capture) {
  const assert = require('node:assert/strict')
  const server = require('node:http2').createSecureServer()
  try {
    const mark = capture('node:http2.Http2SecureServer', server)
    assert.equal(server.listening, false)
    assert.equal(server.address(), null)
    assert.equal(server.setTimeout(0), server)
    assert.equal(server.updateSettings({ maxConcurrentStreams: 3 }), undefined)
    mark('listening', 'address', 'setTimeout', 'updateSettings')
  } finally {
    server.close()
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
    const stream = run({ files: ['returned-context.cjs'], isolation: 'none' })
    const results = capture('node:test.TestsStream', stream)
    for await (const { type, data } of stream) {
      if (type === 'test:fail') throw data.details.error
      if (type === 'test:pass') passed.push(data.name)
    }
    assert.deepEqual(passed, ['example', 'group'])
    results('[Symbol.asyncIterator]')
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

// 原生端仅使用临时工作目录中的本地管道，系统引擎仅使用会话内存卷。被拒连接不应产生 HTTP/2 会话。
async function http2Limit(require, capture) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const http2 = require('node:http2')
  const net = require('node:net')
  const path = 'http2-limit.sock'
  const server = http2.createServer()
  const count = () => new Promise((resolve, reject) => {
    server.getConnections((error, value) => error ? reject(error) : resolve(value))
  })
  assert.equal('maxConnections' in server, false)
  assert.equal('connections' in server, false)
  server.maxConnections = 0
  const sessions = []
  server.on('session', session => sessions.push(session))
  let dropped
  let client
  try {
    server.listen(path)
    await once(server, 'listening')
    const mark = capture('node:http2.Http2Server', server)
    assert.equal(server.listening, true)
    assert.equal(server.maxConnections, 0)
    const drop = once(server, 'drop')
    dropped = net.connect(path)
    const closed = once(dropped, 'close')
    dropped.resume()
    assert.deepEqual(await drop, [])
    await closed
    assert.equal(await count(), 0)
    assert.equal(sessions.length, 0)

    server.maxConnections = 1
    server.once('stream', stream => {
      stream.respond({ ':status': 204 })
      stream.end()
    })
    client = http2.connect('http://localhost', { createConnection: () => net.connect(path) })
    const request = client.request({ ':path': '/limit' })
    const response = once(request, 'response')
    const end = once(request, 'end')
    request.resume()
    assert.equal((await response)[0][':status'], 204)
    await end
    assert.equal(server.maxConnections, 1)
    assert.equal(await count(), 1)
    assert.equal(sessions.length, 1)
    mark('maxConnections', 'listen', 'listening', 'getConnections')
  } finally {
    dropped?.destroy()
    client?.destroy()
    for (const session of sessions) session.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

// 客户端和服务端只使用同一会话中的双工流，不监听端口，不进行地址解析。
async function http2(require, capture) {
  const assert = require('node:assert/strict')
  const http2 = require('node:http2')
  const { once } = require('node:events')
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
    a.destroy()
    b.destroy()
  }
}

const collect = {
  reporters, 'stream-events': collectStreamEvents,
  files, timers, tests, histograms, 'http2-limit': http2Limit, http2, watchers, hooks, messaging, locks, timing, secure,
  'secure-limit': secureLimit,
  ...networkCollectors,
}
const contextSource = `const { test, suite } = require('node:test')
suite('group', s => {
  globalThis.captureReturnedContext('SuiteContext', s, 'group')
  test('example', t => globalThis.captureReturnedContext('TestContext', t, 'example'))
})`

export function returnedObjectCases() {
  return Object.entries(collect).map(([family, execute]) => {
    const id = 'behavior/returned-' + family
    const returnedObjects = returnObjectManifest.filter(item => item.testId === id)
    // 拆分到专用授权模式的成员不得把同一工厂再登记一次。执行清单与离线复算使用同一组路径。
    const members = Object.create(null)
    for (const { owner, member } of returnedObjects) (members[owner] ??= []).push(member)
    return {
      id, filename: id + '.cjs', category: 'structure', mode: returnedObjects[0].mode,
      modules: [...new Set(returnedObjects.map(item => item.owner.split('.')[0]))],
      returnedObjects, apis: returnedObjects.map(item => item.id), verifiedApis: [],
      fixtures: family === 'tests' ? [{ path: 'returned-context.cjs', base64: Buffer.from(contextSource).toString('base64') }] : [],
      source: 'const { rows, capture } = (' + recorder.toString() + ')(require,' + JSON.stringify(members) + ')\n' +
        'await (' + execute.toString() + ')(require, capture' +
        (family === 'tcp-family' ? ', ' + connectionEndpoint.toString() : '') +
        (family === 'files' ? ', ' + inspectFileMembers.toString() : '') + ')\nreturn rows',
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

function locationNote({ owner, member }, status, target) {
  if (owner === 'node:stream.EventEmitterAsyncResource' && member === null && status === 'PASS' && !target.exported) {
    return 'stream 从 EventEmitter 继承该构造器。此处的导出标记只检查模块自有属性。'
  }
  if (owner === 'node:fs.StatsFs') return '类型声明采用 StatsFs，文档和原生返回对象使用 StatFs。两种定位共用同一对象。'
  if (owner === 'node:async_hooks.AsyncHook' && status === 'UNOBSERVED') {
    return '该名称属于模块入口 node:async_hooks.' + member + '，不是 createHook() 返回对象上的成员。'
  }
  if (owner === 'node:perf_hooks.PerformanceNodeTiming' && target?.kind === 'missing' &&
      (member === 'uvMetricsInfo' || member === 'uvMetricsInfoBigInt')) {
    return '系统 JavaScriptEngine 未公开此隔离环境的 libuv 事件循环计数。'
  }
  if (status !== 'UNOBSERVED') return
  if (owner === 'node:net.Server' && member === 'dropMaxConnection') return '该属性用于集群工作进程，本例未启用集群。'
  if (owner === 'node:net.Socket' && member === 'autoSelectFamilyAttemptedAddresses') {
    return '启用自动选择且去重后至少有两个候选地址时，Node.js 在首次尝试前创建列表。'
  }
  if (owner === 'node:test.MockTracker' && member === 'module') return '模块模拟需要独立的实验性启动开关。'
  if (member === 'asIndexedPairs') return '类型继承清单包含此名称，锁定版本的可读流上未观察到。'
  if (member === 'writableAborted') return '可写流声明包含此属性，当前双工流实例上未观察到。'
  if (member === 'connections') return 'Node.js 15.0.0 已移除 Server.connections（DEP0020），当前连接数通过 server.getConnections() 读取。'
  if (member === 'maxConnections') return '未监听且未设置连接上限的服务器上未观察到此属性。'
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
  const note = locationNote(item, status, target)
  return { ...item, reference: reference ?? null, target: target ?? null, status, differences, operation, note }
}

function markdown(report) {
  const { summary, rows } = report
  const lines = [
    '# 工厂返回对象对照', '',
    '从真实对象读取公开成员的属性描述符。此表独立于顶层 API 反射和常规行为通过率。',
    '类型行记录对象来源、实例类名和模块是否导出同名键。取得实例不能证明可以直接构造。',
    '结构一致只说明本次观察的描述符一致。操作列只列出两端实际执行并断言成功的调用或取值。',
    '不含实验流迭代接口。文件与文件监听器仅使用本次测试目录，Android 使用内存卷。HTTP/2 会话使用内存双工流，明文连接上限使用本地管道。',
    'HTTP 请求停在连接交付前，普通 TLS 对象只观察握手前状态。安全服务器的连接上限另用临时证书及本机回环验证，设备需支持系统 ALPN。终端字段使用本次测试独占的伪终端。', '',
    '| 观察项 | 结构一致 | 结构差异 | 原生未测 | 目标未测 | 两端均未观察到 | 方法或取值断言 |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    '| ' + [summary.total, ...Object.keys(labels).map(key => summary[key]), summary.operations].join(' | ') + ' |',
    '', '## 分项记录', '',
    '| 公开路径 | 实例来源 | 结论 | 原生 | 目标 | 差异字段 | 操作 | 样本 | 说明 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  function describe(item) {
    if (!item) return '未测'
    if (item.kind === 'instance') return (item.className ?? '匿名') + (item.exported ? '，同名导出' : '，无同名导出')
    return item.kind === 'missing' ? '未观察到' : item.kind + ' / ' + item.placement
  }
  for (const row of rows) {
    const cells = [row.id, row.route, labels[row.status], describe(row.reference), describe(row.target),
      row.differences.join(', ') || '—', row.operation ?? '—', row.testId, row.note ?? '']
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
    for (const [result, objects] of [[reference, node], [target, android]]) {
      if (objects && (Object.keys(objects).length !== apis.length || apis.some(path => !Object.hasOwn(objects, path)))) {
        result.status = 'invalid'
        result.reason = '返回对象实测路径与本次探针清单不一致'
      }
    }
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
