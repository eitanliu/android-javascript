import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { connectionEndpoint } from './connection-endpoint.mjs'
import { inspectFileMembers } from './file-members.mjs'
import { collectFileResponses, collectStreamFields } from './return-http2-fields.mjs'
import { collectHttp2Sessions } from './return-http2-sessions.mjs'
import { collectHttp2Streams } from './return-http2-streams.mjs'
import { collectTestsStream } from './return-test-stream.mjs'
import { networkCollectors, networkFamilies } from './return-network.mjs'
import { reporters } from './return-reporters.mjs'
import { secureLimit } from './return-secure-limit.mjs'
import { collectStreamEvents, streamEventFamily } from './return-stream-events.mjs'

// 白名单按公开文档和声明中的类型编排。只观察工厂返回值，不枚举运行库私有键。
const symbols = 'hasRef ref unref [Symbol.dispose]'
const metrics = 'count countBigInt exceeds exceedsBigInt max maxBigInt mean min minBigInt percentile percentileBigInt percentiles percentilesBigInt reset stddev'
const events = 'addListener emit on once prependListener prependOnceListener removeListener off removeAllListeners setMaxListeners getMaxListeners listeners rawListeners listenerCount eventNames'
const statFields = 'bavail bfree blocks bsize ffree files frsize type'
const serverMembers = events + ' setTimeout updateSettings timeout address connections listening'
const serverLifecycle = 'close [Symbol.asyncDispose] listen getConnections ref unref maxConnections'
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
    ['node:http2.Http2SecureServer', 'TLS 回环监听，先触发 drop 再恢复 HTTP/2 请求', serverLifecycle],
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
    ['node:http2.Http2Server', 'http2.createServer()，会话内管道拒绝连接后恢复 HTTP/2 请求', serverMembers + ' ' + serverLifecycle],
  ],
  'http2-files': [
    ['node:http2.ServerHttp2Stream', "server.on('stream')，从当前测试目录或内存卷传输文件范围", 'respondWithFD respondWithFile'],
  ],
  http2: [
    ['node:http2.Http2Session', 'http2.connect() → Http2Session', session],
    ['node:http2.ClientHttp2Session', 'http2.connect()', session + ' request'],
    ['node:http2.ServerHttp2Session', 'http2.performServerHandshake()', session + ' altsvc origin server'],
    ['node:http2.Http2Stream', 'client.request() → Http2Stream', stream],
    ['node:http2.ClientHttp2Stream', 'client.request()', stream],
    ['node:http2.ServerHttp2Stream', "server.on('stream')", stream + ' additionalHeaders pushStream respond headersSent pushAllowed'],
  ],
}

export const returnObjectManifest = Object.entries(families).flatMap(([family, items]) =>
  items.flatMap(([owner, route, members]) => {
    const prefix = owner.endsWith('.scheduler') ? owner : owner + '.prototype'
    const names = members.split(' ').filter(Boolean)
    // 专项只增加该模式实际核对的成员，工厂本身由常规样本记录。
    if (family !== 'secure-limit' && family !== 'http2-files') names.unshift(null)
    return names.map(member => ({
      id: member === null ? owner : prefix + (member.startsWith('[') ? '' : '.') + member,
      owner, route, member, testId: 'behavior/returned-' + family,
      mode: family === 'secure-limit' ? 'http2-limit-loopback' :
        family === 'tcp-family' ? 'tcp-family-loopback' : family === 'terminal' ? 'pty' :
        ['files', 'tests', 'watchers', 'connection-limit', 'http2-limit', 'http2-files'].includes(family) ? 'memory' : 'default',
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
  const { once } = require('node:events')
  const { buffer } = require('node:stream/consumers')
  assert.equal(fs, require('node:fs/promises'))
  await inspectMembers(require, capture)
  const folder = 'returned-files'
  const file = folder + '/sample'
  await fs.mkdir(folder)
  try {
    const handle = await fs.open(file, 'w+')
    const mark = capture('node:fs/promises.FileHandle', handle)
    try {
      assert.ok(handle.fd >= 0)
      const write = await handle.write('abc')
      assert.equal(write.bytesWritten, 3)
      const read = await handle.read(Buffer.alloc(2), 0, 2, 1)
      assert.equal(read.buffer.toString(), 'bc')
      mark('fd', 'write', 'read')
      assert.equal(await handle.writeFile('d'), undefined)
      assert.equal(await handle.appendFile('ef'), undefined)
      assert.equal(await fs.readFile(file, 'utf8'), 'abcdef')
      mark('writeFile', 'appendFile')

      const parts = [Buffer.from('12'), Buffer.from('3')]
      const written = await handle.writev(parts, 1)
      assert.equal(written.bytesWritten, 3)
      assert.equal(written.buffers, parts)
      const target = [Buffer.alloc(2), Buffer.alloc(4)]
      const received = await handle.readv(target, 0)
      assert.equal(received.bytesRead, 6)
      assert.equal(received.buffers, target)
      assert.deepEqual(target.map(part => part.toString()), ['a1', '23ef'])
      mark('writev', 'readv')
      assert.equal(await handle.truncate(4), undefined)
      assert.equal(await handle.datasync(), undefined)
      assert.equal(await handle.sync(), undefined)
      assert.equal(await fs.readFile(file, 'utf8'), 'a123')
      const before = await handle.stat()
      assert.equal(before.size, 4)
      assert.ok(before.isFile())
      mark('truncate', 'datasync', 'sync', 'stat')
      // 仅操作本例创建的文件，所有者和组保持原值。
      assert.equal(await handle.chown(before.uid, before.gid), undefined)
      assert.equal(await handle.chmod(0o600), undefined)
      assert.equal(await handle.utimes(1700000000, 1700000010), undefined)
      const after = await fs.stat(file)
      assert.equal(after.uid, before.uid)
      assert.equal(after.gid, before.gid)
      assert.equal(after.mode & 0o777, 0o600)
      assert.equal(after.atimeMs, 1700000000000)
      assert.equal(after.mtimeMs, 1700000010000)
      mark('chown', 'chmod', 'utimes')
      await handle.close()
      assert.equal(handle.fd, -1)
      mark('close')
    } finally {
      await handle.close()
    }
    const text = 'a\nb\r\nc'
    const writer = await fs.open(file, 'w')
    try {
      const output = writer.createWriteStream()
      const closed = once(output, 'close')
      output.end(text)
      await closed
      assert.equal(output.bytesWritten, text.length)
      assert.equal(writer.fd, -1)
      mark('createWriteStream')
    } finally {
      await writer.close()
    }
    const reader = await fs.open(file, 'r')
    try {
      const input = reader.createReadStream({ start: 2, end: 4 })
      assert.equal((await buffer(input)).toString(), 'b\r\n')
      assert.equal(input.bytesRead, 3)
      mark('createReadStream')
    } finally {
      await reader.close()
    }
    const lines = await fs.open(file, 'r')
    try {
      assert.deepEqual(await Array.fromAsync(lines.readLines({ autoClose: false })), ['a', 'b', 'c'])
      mark('readLines')
    } finally {
      await lines.close()
    }
    const web = await fs.open(file, 'r')
    try {
      assert.equal((await buffer(web.readableWebStream())).toString(), text)
      mark('readableWebStream')
    } finally {
      await web.close()
    }
    const source = await fs.open(file, 'r')
    try {
      assert.equal(await source.readFile('utf8'), text)
      mark('readFile')
    } finally {
      assert.equal(await source[Symbol.asyncDispose](), undefined)
    }
    assert.equal(source.fd, -1)
    await assert.rejects(source.stat(), { code: 'EBADF' })
    mark('[Symbol.asyncDispose]')

    const dir = await fs.opendir(folder)
    const directory = capture('node:fs.Dir', dir)
    try {
      assert.equal(dir.path, folder)
      assert.equal((await dir.read()).name, 'sample')
      assert.equal(await dir.read(), null)
      directory('path', 'read')
    } finally {
      assert.equal(await dir.close(), undefined)
    }
    assert.throws(() => dir.readSync(), { code: 'ERR_DIR_CLOSED' })
    directory('close')
    const sync = await fs.opendir(folder)
    try {
      assert.equal(sync.readSync().name, 'sample')
      assert.equal(sync.readSync(), null)
    } finally {
      assert.equal(sync.closeSync(), undefined)
    }
    assert.throws(() => sync.readSync(), { code: 'ERR_DIR_CLOSED' })
    directory('readSync', 'closeSync')
    const listing = await fs.opendir(folder)
    const iterator = listing[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.name, 'sample')
    assert.equal((await iterator.next()).done, true)
    assert.throws(() => listing.readSync(), { code: 'ERR_DIR_CLOSED' })
    directory('[Symbol.asyncIterator]')
    for (const [symbol, name] of [[Symbol.dispose, '[Symbol.dispose]'], [Symbol.asyncDispose, '[Symbol.asyncDispose]']]) {
      const instance = await fs.opendir(folder)
      const result = instance[symbol]()
      if (symbol === Symbol.asyncDispose) {
        assert.ok(result instanceof Promise)
        assert.equal(await result, undefined)
      } else assert.equal(result, undefined)
      assert.throws(() => instance.readSync(), { code: 'ERR_DIR_CLOSED' })
      directory(name)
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
    const alias = capture('node:fs.StatsFs', volume)
    assert.ok(Number.isSafeInteger(volume.bsize) && volume.bsize > 0)
    assert.ok(Number.isSafeInteger(volume.blocks) && volume.blocks >= 0)
    const keys = ['bavail', 'bfree', 'blocks', 'bsize', 'ffree', 'files', 'frsize', 'type']
    for (const key of keys) assert.ok(Number.isInteger(volume[key]), key)
    assert.ok(volume.bavail <= volume.bfree && volume.bfree <= volume.blocks)
    fields(...keys)
    assert.equal(volume.constructor.name, 'StatFs')
    assert.equal(Object.hasOwn(fs, 'StatsFs'), false)
    alias(...keys)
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

async function timing(require, capture) {
  const assert = require('node:assert/strict')
  const { performance } = require('node:perf_hooks')
  const entry = performance.nodeTiming
  const mark = capture('node:perf_hooks.PerformanceNodeTiming', entry)
  assert.equal(entry.name, 'node')
  assert.equal(entry.entryType, 'node')
  assert.equal(entry.startTime, 0)
  assert.equal(entry.toJSON().name, entry.name)
  mark('name', 'entryType', 'startTime', 'toJSON')
  // 首轮脚本可能早于原生事件循环。进入下一轮后只看各自时钟中的先后关系和毫秒增量。
  await new Promise(resolve => setImmediate(resolve))
  const { environment, bootstrapComplete, loopStart, loopExit, duration, idleTime } = entry
  assert.ok(environment >= 0 && environment <= bootstrapComplete)
  assert.ok(bootstrapComplete <= loopStart && loopStart <= duration)
  assert.equal(loopExit, -1)
  assert.ok(idleTime >= 0 && idleTime <= duration)
  const before = performance.now()
  await require('node:timers/promises').setTimeout(20)
  const result = entry.toJSON()
  assert.equal(result.environment, environment)
  assert.equal(result.bootstrapComplete, bootstrapComplete)
  assert.equal(result.loopStart, loopStart)
  assert.equal(result.loopExit, -1)
  assert.ok(result.duration > duration && result.duration >= before && result.duration <= performance.now())
  assert.ok(result.idleTime > idleTime && result.idleTime <= result.duration)
  mark('environment', 'bootstrapComplete', 'loopStart', 'loopExit', 'duration', 'idleTime')
}

// 使用专用事件名，保留服务器本身的连接、会话和错误监听器。
function inspectServer(assert, server, mark) {
  const key = Symbol('local')
  const order = []
  const head = () => order.push('head')
  const tail = () => order.push('tail')
  const limit = server.getMaxListeners()
  assert.equal(server.setMaxListeners(16), server)
  assert.equal(server.getMaxListeners(), 16)
  server.setMaxListeners(limit)
  assert.equal(server.addListener(key, tail), server)
  assert.equal(server.prependListener(key, head), server)
  assert.equal(server.once(key, head), server)
  assert.equal(server.prependOnceListener(key, tail), server)
  assert.equal(server.on(key, tail), server)
  assert.ok(server.eventNames().includes(key))
  assert.equal(server.listenerCount(key), 5)
  assert.deepEqual(server.listeners(key), [tail, head, tail, head, tail])
  assert.equal(server.rawListeners(key)[0].listener, tail)
  assert.equal(server.emit(key), true)
  assert.deepEqual(order, ['tail', 'head', 'tail', 'head', 'tail'])
  assert.equal(server.off(key, head), server)
  assert.equal(server.removeListener(key, tail), server)
  assert.deepEqual(server.listeners(key), [tail])
  assert.equal(server.removeAllListeners(key), server)
  assert.equal(server.emit(key), false)
  mark('addListener', 'emit', 'on', 'once', 'prependListener', 'prependOnceListener', 'removeListener', 'off',
    'removeAllListeners', 'setMaxListeners', 'getMaxListeners', 'listeners', 'rawListeners', 'listenerCount', 'eventNames')
  assert.equal(server.timeout, 0)
  assert.equal(server.setTimeout(123), server)
  assert.equal(server.timeout, 123)
  assert.equal(server.setTimeout(0), server)
  assert.equal(server.timeout, 0)
  assert.equal(server.updateSettings({ maxConcurrentStreams: 3 }), undefined)
  mark('setTimeout', 'timeout', 'updateSettings')
}

// 未监听实例只核对同一会话中的上下文与票据标识，不将其写入报告或作为跨进程票据使用。
function secure(require, capture, inspect) {
  const assert = require('node:assert/strict')
  const server = require('node:http2').createSecureServer()
  try {
    const mark = capture('node:http2.Http2SecureServer', server)
    assert.equal(server.listening, false)
    assert.equal(server.address(), null)
    inspect(assert, server, mark)
    const original = server.getTicketKeys()
    assert.ok(Buffer.isBuffer(original) && original.length === 48)
    assert.equal(server.setSecureContext({ minVersion: 'TLSv1.2' }), undefined)
    const next = server.getTicketKeys()
    assert.ok(Buffer.isBuffer(next) && next.length === 48 && !next.equals(original))
    assert.equal(server.setTicketKeys(original), undefined)
    assert.ok(server.getTicketKeys().equals(original))
    assert.equal(server.addContext('local.test', { minVersion: 'TLSv1.2' }), undefined)
    assert.throws(() => server.addContext('', {}), { code: 'ERR_TLS_REQUIRED_SERVER_NAME' })
    mark('listening', 'address', 'addContext', 'getTicketKeys', 'setTicketKeys', 'setSecureContext')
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
    if (type === 'Timeout') {
      // 分别按数值和句柄取消，再复用已触发的定时器。两轮触发均不应收到已取消的回调。
      const calls = []
      const numeric = timers.setTimeout(() => calls.push('numeric'), 1)
      const id = numeric[Symbol.toPrimitive]()
      assert.ok(Number.isSafeInteger(id) && id > 0)
      assert.equal(Number(numeric), id)
      timers.clearTimeout(id)
      const closed = timers.setTimeout(() => calls.push('closed'), 1)
      assert.equal(closed.close(), closed)
      let tick = Promise.withResolvers()
      const active = timers.setTimeout(() => {
        calls.push('tick')
        tick.resolve()
      }, 1)
      try {
        await tick.promise
        tick = Promise.withResolvers()
        assert.equal(active.refresh(), active)
        await tick.promise
        assert.deepEqual(calls, ['tick', 'tick'])
        mark('refresh', 'close', '[Symbol.toPrimitive]')
      } finally {
        timers.clearTimeout(active)
      }
    }
  }
  const scheduler = require('node:timers/promises').scheduler
  assert.equal(timers.promises.scheduler, scheduler)
  const mark = capture('node:timers/promises.scheduler', scheduler)
  assert.equal(await scheduler.wait(1), undefined)
  assert.equal(await scheduler.yield(), undefined)
  mark('wait', 'yield')
}

async function tests(require, capture, inspectStream) {
  const assert = require('node:assert/strict')
  const { mock, run } = require('node:test')
  const tracker = capture('node:test.MockTracker', mock)
  const clock = mock.timers
  const timers = capture('node:test.MockTimers', clock)
  const original = { Date, setTimeout }
  try {
    const fn = mock.fn(x => x + 1)
    const called = capture('node:test.MockFunctionContext', fn.mock)
    assert.equal(fn(5), 6)
    assert.equal(fn.mock.callCount(), 1)
    assert.deepEqual(fn.mock.calls[0].arguments, [5])
    assert.equal(fn.mock.calls[0].result, 6)
    fn.mock.mockImplementation(x => x + 2)
    fn.mock.mockImplementationOnce(x => x - 2)
    assert.equal(fn(4), 2)
    assert.equal(fn(4), 6)
    fn.mock.resetCalls()
    assert.deepEqual(fn.mock.calls, [])
    fn.mock.restore()
    assert.equal(fn(4), 5)
    called('callCount', 'calls', 'mockImplementation', 'mockImplementationOnce', 'resetCalls', 'restore')
    const box = { value: 0 }
    const field = mock.property(box, 'value', 3)
    const accessed = capture('node:test.MockPropertyContext', field.mock)
    assert.equal(box.value, 3)
    assert.equal(field.mock.accessCount(), 1)
    field.mock.mockImplementation(4)
    field.mock.mockImplementationOnce(5)
    assert.equal(box.value, 5)
    assert.equal(field.value, 4)
    assert.deepEqual(field.mock.accesses.map(row => [row.type, row.value]), [
      ['get', 3], ['set', 4], ['get', 5], ['get', 4],
    ])
    field.mock.resetAccesses()
    assert.deepEqual(field.mock.accesses, [])
    field.mock.restore()
    assert.equal(box.value, 0)
    accessed('accessCount', 'accesses', 'mockImplementation', 'mockImplementationOnce', 'resetAccesses', 'restore')
    const target = {
      add(x) { return x + 1 },
      get current() { return 2 },
      set next(x) { this.value = x },
    }
    mock.method(target, 'add', x => x * 2)
    mock.getter(target, 'current', () => 3)
    mock.setter(target, 'next', x => { target.value = x - 1 })
    assert.equal(target.add(5), 10)
    assert.equal(target.current, 3)
    target.next = 4
    assert.equal(target.value, 3)
    mock.restoreAll()
    assert.equal(target.add(5), 6)
    assert.equal(target.current, 2)
    target.next = 4
    assert.equal(target.value, 4)
    tracker('fn', 'property', 'method', 'getter', 'setter', 'restoreAll')

    clock.enable({ apis: ['Date', 'setTimeout'], now: 10 })
    assert.equal(Date.now(), 10)
    const order = []
    setTimeout(() => order.push('late'), 8)
    setTimeout(() => order.push('early'), 3)
    clock.setTime(12)
    assert.equal(Date.now(), 12)
    assert.deepEqual(order, [])
    clock.tick(1)
    assert.deepEqual(order, ['early'])
    clock.runAll()
    assert.deepEqual(order, ['early', 'late'])
    clock.reset()
    assert.equal(Date, original.Date)
    assert.equal(setTimeout, original.setTimeout)
    clock.enable({ apis: ['Date'], now: 24 })
    assert.equal(Date.now(), 24)
    clock[Symbol.dispose]()
    assert.equal(Date, original.Date)
    timers('enable', 'setTime', 'tick', 'runAll', 'reset', '[Symbol.dispose]')
    mock.method(target, 'add', () => 42)
    assert.equal(target.add(0), 42)
    mock.reset()
    assert.equal(target.add(0), 1)
    tracker('timers', 'reset')
  } finally {
    mock.reset()
  }
  const fs = require('node:fs')
  fs.writeFileSync('returned-context.cjs.snapshot', 'exports["group > example 1"] = "\\nvalue=42\\n";\n')
  fs.writeFileSync('returned-value.txt', 'value=43')
  const marked = {}
  const contexts = {}
  const hooks = []
  globalThis.captureReturnedContext = (name, value, title) => {
    const suite = name === 'SuiteContext'
    contexts[name] = value
    const mark = marked[name] = capture('node:test.' + name, value)
    assert.equal(value.name, title)
    assert.equal(value.fullName, suite ? 'group' : 'group > example')
    assert.equal(require('node:path').basename(value.filePath), 'returned-context.cjs')
    assert.equal(value.passed, false)
    assert.equal(value.attempt, 0)
    assert.equal(value.signal.aborted, false)
    value.diagnostic('local-' + title)
    value.log('event-' + title, { title })
    mark('name', 'signal', 'fullName', 'filePath', 'attempt')
    return hooks
  }
  try {
    const passed = []
    const diagnostics = []
    const logs = []
    const stream = run({ files: ['returned-context.cjs'], isolation: 'none' })
    const results = capture('node:test.TestsStream', stream)
    for await (const { type, data } of stream) {
      if (type === 'test:fail') throw data.details.error
      if (type === 'test:pass') {
        passed.push(data.name)
        if (data.name === 'skipped') assert.equal(data.skip, 'later')
        if (data.name === 'pending') assert.equal(data.todo, 'planned')
      }
      if (type === 'test:diagnostic' && data.message.startsWith('local-')) diagnostics.push(data.message)
      if (type === 'test:log') logs.push([data.message, data.data.title])
    }
    assert.deepEqual(passed, ['skipped', 'pending', 'example', 'group'])
    assert.deepEqual(diagnostics, ['local-example', 'local-group'])
    assert.deepEqual(logs, [['event-group', 'group'], ['event-example', 'example']])
    for (const name of ['SuiteContext', 'TestContext']) {
      assert.equal(contexts[name].passed, true)
      marked[name]('passed', 'diagnostic', 'log')
    }
    assert.deepEqual(hooks, ['before', 'enter:skipped', 'exit:skipped', 'enter:pending', 'exit:pending', 'after'])
    marked.TestContext('tags', 'workerId', 'error', 'mock', 'assert', 'plan', 'waitFor', 'runOnly', 'test', 'skip', 'todo',
      'before', 'beforeEach', 'afterEach', 'after', 'assert.called', 'assert.callCount', 'assert.nthCalledWith',
      'assert.lastCalledWith', 'assert.snapshot', 'assert.fileSnapshot')
    results('[Symbol.asyncIterator]')
    await inspectStream(require, results)
  } finally {
    delete globalThis.captureReturnedContext
  }
}

async function histograms(require, capture) {
  const assert = require('node:assert/strict')
  const hooks = require('node:perf_hooks')
  const { setTimeout: wait } = require('node:timers/promises')
  function near(value, expected) {
    assert.ok(Math.abs(value - expected) < 1e-10, value + ' != ' + expected)
  }
  function empty(value, firstBucket) {
    assert.equal(value.count, 0)
    assert.equal(value.countBigInt, 0n)
    assert.equal(value.minBigInt, 2n ** 63n - 1n)
    assert.equal(value.min, Number(value.minBigInt))
    assert.equal(value.max, 0)
    assert.equal(value.maxBigInt, 0n)
    assert.equal(value.exceeds, 0)
    assert.equal(value.exceedsBigInt, 0n)
    assert.ok(Number.isNaN(value.mean) && Number.isNaN(value.stddev))
    assert.equal(value.percentile(50), firstBucket)
    assert.equal(value.percentileBigInt(50), BigInt(firstBucket))
    assert.deepEqual([...value.percentiles], [[100, 0]])
    assert.deepEqual([...value.percentilesBigInt], [[100, 0n]])
  }
  // 三类对象的指标继承自同一原型，按各自样本核对，不能借用记录器的结果替代快照或监控器。
  function metrics(value, mark, count, exceeds) {
    assert.ok(count > 0)
    assert.equal(value.count, count)
    assert.equal(value.countBigInt, BigInt(count))
    assert.equal(value.exceeds, exceeds)
    assert.equal(value.exceedsBigInt, BigInt(exceeds))
    assert.equal(value.min, Number(value.minBigInt))
    assert.equal(value.max, Number(value.maxBigInt))
    assert.ok(value.min > 0 && value.min <= value.mean && value.mean <= value.max)
    assert.ok(Number.isFinite(value.stddev) && value.stddev >= 0)
    assert.equal(value.percentile(100), value.max)
    assert.equal(value.percentileBigInt(100), value.maxBigInt)
    assert.equal(value.percentiles.get(0), value.min)
    assert.deepEqual([...value.percentilesBigInt].map(([rank, n]) => [rank, Number(n)]), [...value.percentiles])
    mark('count', 'countBigInt', 'exceeds', 'exceedsBigInt', 'min', 'minBigInt', 'max', 'maxBigInt',
      'mean', 'stddev', 'percentile', 'percentileBigInt', 'percentiles', 'percentilesBigInt')
  }
  const histogram = hooks.createHistogram()
  const record = capture('node:perf_hooks.RecordableHistogram', histogram)
  empty(histogram, 0)
  histogram.record(3)
  histogram.record(5)
  assert.equal(histogram.count, 2)
  record('record', 'count')
  const frozen = histogram.snapshot()
  histogram.record(7)
  assert.equal(frozen.count, 2)
  assert.equal(frozen.min, 3)
  assert.equal(frozen.max, 5)
  metrics(histogram, record, 3, 0)
  assert.equal(histogram.mean, 5)
  assert.equal(histogram.percentile(75), 5)
  assert.equal(histogram.percentiles.get(75), 7)
  histogram.reset()
  empty(histogram, 0)
  histogram.recordCorrected(8, 2)
  assert.deepEqual([histogram.count, histogram.min, histogram.max, histogram.mean], [4, 2, 8, 5])
  const extra = hooks.createHistogram()
  extra.record(11)
  histogram.add(extra)
  assert.deepEqual([histogram.count, histogram.max], [5, 11])
  histogram.subtract(extra)
  assert.deepEqual([histogram.count, histogram.max], [4, 8])
  record('recordCorrected', 'add', 'subtract', 'reset')

  // recordDelta 的首次调用只建立起点，后续间隔以纳秒表示。
  histogram.reset()
  const start = hooks.performance.now()
  histogram.recordDelta()
  assert.equal(histogram.count, 0)
  await wait(15)
  histogram.recordDelta()
  assert.equal(histogram.count, 1)
  assert.ok(histogram.min >= 1e6 && histogram.min <= (hooks.performance.now() - start + 1) * 1e6)
  record('recordDelta')

  const source = hooks.createHistogram({ highest: 1000, halfLife: 1, threshold: 3 })
  source.record(1)
  source.record(2)
  const baseline = source.snapshot()
  for (const n of [3, 4, 6, 2000]) source.record(n)
  const sample = source.snapshot()
  const snapshot = capture('node:perf_hooks.Histogram', sample)
  assert.equal(sample.constructor, frozen.constructor)
  metrics(sample, snapshot, 5, 1)
  assert.equal(sample.min, 1)
  assert.equal(sample.max, 6)
  assert.equal(sample.mean, 3.2)
  near(sample.stddev, 1.7204650534085253)
  near(sample.skewness, 0.3958703373438167)
  near(sample.kurtosis, -1.0054784514243975)
  assert.equal(sample.ewmaMean, 4.5625)
  near(sample.ewmaStddev, 1.6189792308735773)
  assert.equal(sample.ewmaErrorRate, 0.75)
  assert.equal(sample.burnRate(0.75), 3)
  snapshot('skewness', 'kurtosis', 'ewmaMean', 'ewmaStddev', 'ewmaErrorRate', 'burnRate')
  assert.equal(sample.countAt(3), 1)
  assert.equal(sample.cdf(3), 0.6)
  assert.equal(sample.ccdf(3), 0.4)
  assert.deepEqual([...sample.linearBuckets(2)], [[2, 2], [4, 2], [6, 1]])
  assert.deepEqual([...sample.logBuckets(1, 2)], [[1, 1], [2, 1], [4, 2], [8, 1]])
  assert.deepEqual([...sample.percentiles], [[0, 1], [50, 3], [75, 4], [87.5, 6], [100, 6]])
  assert.deepEqual([...sample.percentilesAt([50, 87.5, 100])], [[50, 3], [87.5, 4], [100, 6]])
  snapshot('countAt', 'cdf', 'ccdf', 'linearBuckets', 'logBuckets', 'percentilesAt')

  const next = sample.snapshot()
  const serialized = sample.export()
  const restored = hooks.importHistogram(serialized)
  assert.equal(restored.count, 5)
  assert.equal(restored.mean, 3.2)
  assert.equal(restored.ewmaMean, sample.ewmaMean)
  assert.equal(sample.diff(next).count, 0)
  const delta = sample.diff(baseline)
  assert.deepEqual([delta.count, delta.min, delta.max, delta.exceeds], [3, 3, 6, 1])
  snapshot('snapshot', 'export', 'diff')

  const comparison = hooks.createHistogram()
  for (const n of [3, 4, 4, 5, 8]) comparison.record(n)
  const other = comparison.snapshot()
  near(sample.ksTest(other), 0.4)
  near(sample.cliffsD(other), -0.48)
  near(sample.cohensD(other), -0.8318003918560579)
  const ranks = sample.mannWhitneyTest(other)
  assert.equal(ranks.uStatistic, 6.5)
  near(ranks.pValue, 0.20309178757716784)
  const welch = sample.welchTest(other)
  assert.equal(welch.degreesOfFreedom, 8)
  near(welch.tStatistic, -1.315191898442858)
  const interval = sample.meanCI({ confidence: 0.8 })
  near(interval.lower, 1.8810860929076911)
  near(interval.upper, 4.518913907092309)
  assert.deepEqual(sample.percentileCI(60, { confidence: 0.8 }), { __proto__: null, lower: 2, value: 3, upper: 6 })
  snapshot('ksTest', 'cliffsD', 'cohensD', 'mannWhitneyTest', 'welchTest', 'meanCI', 'percentileCI')
  const estimation = sample.qrde({ probabilities: [0, 0.25, 0.5, 0.75, 1], dequantize: 'none' })
  assert.equal(sample.resetCount, 0)
  sample.reset()
  empty(sample, 0)
  assert.equal(sample.resetCount, 1)
  assert.equal(next.count, 5)
  const result = await estimation
  assert.equal(result.count, 5n)
  assert.equal(result.bucketCount, 5)
  near(result.quantiles[2], 3.05792)
  snapshot('qrde', 'reset', 'resetCount')
  const window = hooks.createSlidingWindowHistogram({ chunks: 2, recordsPerChunk: 4 })
  const rolling = capture('node:perf_hooks.SlidingWindowHistogram', window)
  window.record(9)
  assert.equal(window.snapshot().count, 1)
  rolling('record', 'snapshot')
  const prior = window.snapshot()
  window.reset()
  assert.equal(window.snapshot().count, 0)
  assert.equal(prior.min, 9)
  rolling('reset')

  const loop = hooks.monitorEventLoopDelay({ resolution: 5 })
  const monitor = capture('node:perf_hooks.ELDHistogram', loop)
  empty(loop, 511)
  try {
    assert.equal(loop.enable(), true)
    assert.equal(loop.enable(), false)
    while (loop.count < 2) await wait(12)
    assert.equal(loop.disable(), true)
    assert.equal(loop.disable(), false)
    const count = loop.count
    metrics(loop, monitor, count, 0)
    assert.ok(loop.min >= 1e6)
    loop.reset()
    empty(loop, 511)
    assert.equal(loop.enable(), true)
    assert.equal(loop[Symbol.dispose](), undefined)
    assert.equal(loop.disable(), false)
    await wait(12)
    assert.equal(loop.count, 0)
    monitor('enable', 'disable', 'reset', '[Symbol.dispose]')
  } finally {
    loop[Symbol.dispose]()
  }
}

// 原生端仅使用临时工作目录中的本地管道，系统引擎仅使用会话内存卷。被拒连接不应产生 HTTP/2 会话。
async function http2Limit(require, capture, inspect) {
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
  const mark = capture('node:http2.Http2Server', server)
  let dropped
  let client
  try {
    inspect(assert, server, mark)
    server.listen(path)
    await once(server, 'listening')
    assert.equal(server.address(), path)
    assert.equal(await server[Symbol.asyncDispose](), undefined)
    assert.equal(server.listening, false)
    assert.equal(server.address(), path)
    server.listen(path)
    await once(server, 'listening')
    assert.equal(server.address(), path)
    assert.equal(server.unref(), server)
    assert.equal(server.ref(), server)
    mark('address', 'unref', 'ref', '[Symbol.asyncDispose]')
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
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      assert.equal(server.listening, false)
      assert.equal(server.address(), path)
      mark('close')
    }
  }
}

// 客户端和服务端只使用同一会话中的双工流，不监听端口，不进行地址解析。
async function http2(require, record, ...inspectors) {
  const assert = require('node:assert/strict')
  // 协议检查与流消费各用新的连接。只有相同的接收者类型可以沿用首次取得的描述符和操作记录。
  const recorded = new Map()
  function capture(owner, receiver) {
    if (!recorded.has(owner)) recorded.set(owner, { type: receiver.constructor, mark: record(owner, receiver) })
    const entry = recorded.get(owner)
    assert.equal(receiver.constructor, entry.type, owner)
    return entry.mark
  }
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
  for (const inspect of inspectors) await inspect(require, capture)
}

const collect = {
  reporters, 'stream-events': collectStreamEvents,
  files, timers, tests, histograms, 'http2-limit': http2Limit, http2, watchers, hooks, messaging, locks, timing, secure,
  'secure-limit': secureLimit,
  'http2-files': collectFileResponses,
  ...networkCollectors,
}
const contextSource = `const { test, suite } = require('node:test')
const assert = require('node:assert/strict')
suite('group', s => {
  globalThis.captureReturnedContext('SuiteContext', s, 'group')
  test('example', { tags: ['Sample', 'SAMPLE'] }, async t => {
    t.plan(9)
    const hooks = globalThis.captureReturnedContext('TestContext', t, 'example')
    assert.deepEqual(t.tags, ['sample'])
    assert.equal(t.workerId, 1)
    assert.equal(t.error, null)
    assert.equal(t.assert, t.assert)
    assert.equal(t.mock, t.mock)
    const fn = t.mock.fn(value => value + 1)
    assert.equal(fn(1), 2)
    assert.equal(fn(3), 4)
    t.assert.called(fn)
    t.assert.callCount(fn, 2)
    t.assert.nthCalledWith(fn, 1, 1)
    t.assert.lastCalledWith(fn, 3)
    const options = { serializers: [value => 'value=' + value] }
    t.assert.snapshot(42, options)
    t.assert.fileSnapshot(43, 'returned-value.txt', options)
    let attempts = 0
    assert.equal(await t.waitFor(() => {
      if (++attempts === 1) throw Error('retry')
      return 42
    }, { interval: 1 }), 42)
    assert.equal(attempts, 2)
    t.before(() => { hooks.push('before') })
    t.beforeEach(child => { hooks.push('enter:' + child.name) })
    t.afterEach(child => { hooks.push('exit:' + child.name) })
    t.after(() => { hooks.push('after') })
    t.runOnly(true)
    await t.test('filtered', () => assert.fail('filtered test ran'))
    t.runOnly(false)
    await t.test('skipped', child => child.skip('later'))
    await t.test('pending', child => child.todo('planned'))
  })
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
        (family === 'http2-limit' || family === 'secure' ? ', ' + inspectServer.toString() : '') +
        (family === 'http2' ? ', ' + [collectHttp2Sessions, collectStreamFields, collectHttp2Streams].join(', ') : '') +
        (family === 'tests' ? ', ' + collectTestsStream.toString() : '') +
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
  if (owner === 'node:perf_hooks.PerformanceNodeTiming' && (member === 'nodeStart' || member === 'v8Start')) {
    return '该访问器存在，系统引擎未报告启动时刻。由 platform/engine-start-timing 另行核对，不能算作已取得计时。'
  }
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
