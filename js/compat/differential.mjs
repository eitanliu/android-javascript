import { readFile } from 'node:fs/promises'
import { evidence } from './behavior-evidence.mjs'
import { forkCases } from './fork-modes.mjs'
import { cryptoEvidence } from './crypto-evidence.mjs'
import { inheritedEvidence } from './inherited-evidence.mjs'
import { positiveEvidence } from './positive-evidence.mjs'
import { runtimeCases } from './runtime-evidence.mjs'
import { transportEvidence } from './transport-evidence.mjs'
import { utilEvidence } from './util-behavior-evidence.mjs'

const terminalCases = new Set(['parity-tty-loopback', 'parity-tty-cancel'])
const hostFiles = new Set([
  'parity-fs-overloads', 'parity-stream-write', 'parity-path-component', 'parity-returned-handles', ...terminalCases,
])

// 每份契约保留自己的断言。只登记直接使用的入口，不能把全局构造器的使用记到同名模块上。
const contractBranches = {
  'parity-stream-web': {
    'node:stream/web.ReadableStreamTee': 'clone-and-byob',
    'global.TransformStream': 'cancel-during-write',
  },
  'parity-http-connections': {
    'node:http.request': 'custom-connection-failure',
    'node:https.request': 'custom-connection-failure',
  },
  'parity-local-urls': { 'global.fetch': 'data-and-blob-urls' },
  'parity-fetch-types': { 'global.fetch': 'already-aborted-or-invalid-url' },
  'parity-worker-ports': { 'node:worker_threads.Worker': 'invalid-options' },
}

const checks = {
  'parity-returned-handles': {
    'node:fs.promises.open': 'call',
    'node:fs/promises.open': 'call',
    'node:fs/promises.opendir': 'call',
    'node:fs.Dir.prototype.read': 'call',
    'node:timers.setTimeout': 'call',
    'node:timers.setImmediate': 'call',
  },
  'parity-stream-web': {
    'node:stream/web.ReadableStreamTee': 'call',
    'node:stream.Readable.fromWeb': 'call',
    'node:stream.Readable.toWeb': 'call',
    'node:stream.Writable.fromWeb': 'call',
    'node:stream.Writable.toWeb': 'call',
    'node:stream.Duplex.fromWeb': 'call',
    'node:stream.Duplex.toWeb': 'call',
    'node:stream/promises.finished': 'call',
    'node:stream/promises.pipeline': 'call',
    'global.TransformStream': 'constructor',
    'global.TextDecoderStream': 'constructor',
    'global.TextEncoderStream': 'constructor',
  },
  'parity-streams': {
    'node:stream.getDefaultHighWaterMark': 'call',
    'node:stream.setDefaultHighWaterMark': 'call',
    'node:stream.duplexPair': 'call',
    'node:stream.promises.finished': 'call',
    'node:stream/consumers.bytes': 'call',
    'node:stream/consumers.text': 'call',
  },
  'parity-stream-late-close': {
    'node:http2.performServerHandshake': 'call',
    'node:http2.connect': 'call',
    'node:stream.duplexPair': 'call',
    'node:stream.finished': 'call',
    'node:events.once': 'call',
  },
  // 连接完全由测试回调接管。请求对象收到预期错误，没有建立网络连接。
  'parity-http-connections': {
    'node:http.Agent': 'constructor',
    'node:https.Agent': 'constructor',
    'node:http.request': 'error',
    'node:https.request': 'error',
  },
  'parity-buffer': {
    'node:buffer.Buffer.stringLength': 'call',
    'node:buffer.Buffer.byteLength': 'call',
    'node:buffer.Buffer.copyBytesFrom': 'call',
    'node:buffer.transcode': 'call',
    'node:buffer.File.prototype.textStream': 'call',
    'node:string_decoder.StringDecoder.prototype.write': 'call',
    'node:string_decoder.StringDecoder.prototype.end': 'call',
  },
  'parity-buffer-pool': {
    'node:worker_threads.markAsUntransferable': 'call',
    'node:worker_threads.isMarkedAsUntransferable': 'call',
    'global.structuredClone': 'call',
  },
  'parity-file-objects': {
    'node:buffer.Blob': 'constructor',
    'node:buffer.File': 'constructor',
    'node:buffer.Blob.prototype.slice': 'call',
    'node:buffer.File.prototype.bytes': 'call',
    'global.structuredClone': 'call',
  },
  'parity-local-urls': {
    'node:url.URL.createObjectURL': 'call',
    'node:url.URL.revokeObjectURL': 'call',
    'node:buffer.resolveObjectURL': 'call',
    'global.fetch': 'call',
  },
  'parity-fetch': {
    'global.FormData': 'constructor',
    'global.Request': 'constructor',
    'global.Response': 'constructor',
    'node:stream.Readable.isDisturbed': 'call',
  },
  'parity-fetch-types': {
    'global.DOMException': 'constructor',
    'global.Request': 'constructor',
    'global.fetch': 'error',
  },
  'parity-event-target': {
    'node:events.addAbortListener': 'call',
    'node:events.getEventListeners': 'call',
    'node:events.on': 'call',
    'node:util.aborted': 'call',
  },
  'parity-transfer': {
    'node:util.transferableAbortController': 'call',
    'node:util.transferableAbortSignal': 'call',
    'global.structuredClone': 'call',
  },
  'parity-worker-ports': {
    'node:worker_threads.MessageChannel': 'constructor',
    'node:worker_threads.receiveMessageOnPort': 'call',
    'node:worker_threads.getEnvironmentData': 'call',
    'node:worker_threads.setEnvironmentData': 'call',
    'node:worker_threads.Worker': 'error',
  },
  'parity-core': {
    'node:assert.Assert': 'constructor',
    'node:assert.Assert.prototype.partialDeepStrictEqual': 'call',
    'node:assert.CallTracker.prototype.reset': 'call',
    'node:assert.CallTracker.prototype.verify': 'call',
    'node:url.fileURLToPathBuffer': 'call',
    'node:path.win32.matchesGlob': 'call',
  },
  'parity-performance-entries': {
    'node:perf_hooks.performance.nodeTiming': 'value',
    'node:perf_hooks.performance.mark': 'call',
    'node:perf_hooks.performance.measure': 'call',
    'node:perf_hooks.PerformanceMark.prototype.detail': 'getter',
    'node:perf_hooks.PerformanceMeasure.prototype.detail': 'getter',
  },
  'parity-compression': {
    'node:zlib.crc32': 'call',
    'node:zlib.brotliDecompressSync': 'call',
    'node:zlib.zstdDecompressSync': 'call',
    'node:stream/consumers.buffer': 'call',
  },
  'parity-compression-web': {
    'node:stream/web.CompressionStream': 'constructor',
    'node:stream/web.DecompressionStream': 'constructor',
    'global.CompressionStream': 'constructor',
    'global.DecompressionStream': 'constructor',
  },
  'parity-codec-flush': {
    'node:zlib.BrotliCompress.prototype.flush': 'call',
    'node:zlib.BrotliDecompress.prototype.flush': 'call',
    'node:zlib.ZstdCompress.prototype.flush': 'call',
    'node:zlib.ZstdDecompress.prototype.flush': 'call',
    'node:zlib.BrotliCompress.prototype.params': 'call',
    'node:zlib.BrotliDecompress.prototype.params': 'call',
  },
  'parity-module-transform': {
    'node:module.stripTypeScriptTypes': 'call',
    'node:module.Module.stripTypeScriptTypes': 'call',
  },
  'parity-memory-test-discovery': {
    'node:test.run': 'call',
    'node:fs.writeFileSync': 'call',
  },
  'parity-tls-finished-state': {
    'node:tls.TLSSocket.prototype.getFinished': 'call',
    'node:tls.TLSSocket.prototype.getPeerFinished': 'call',
  },
  ...evidence,
  ...cryptoEvidence,
  ...inheritedEvidence,
  ...positiveEvidence,
  ...transportEvidence,
  ...utilEvidence,
  'parity-domain-context': {
    'node:domain.Domain.prototype.members': 'value',
    'node:domain.Domain.prototype.bind': 'call',
    'node:domain.Domain.prototype.run': 'call',
    'node:domain.Domain.prototype.enter': 'call',
    'node:domain.Domain.prototype.exit': 'call',
    'node:domain.Domain.prototype.add': 'call',
    'node:domain.Domain.prototype.remove': 'call',
    'node:domain.Domain.prototype.intercept': 'call',
    'node:domain.active': 'value',
    'node:domain.Domain.prototype.emit': 'event',
  },
  'parity-scheduling-surface': {
    'node:module.wrap': 'call',
    'node:module.wrapper': 'value',
    ...Object.fromEntries(['module', 'module.Module'].flatMap(prefix =>
      ['enableCompileCache', 'getCompileCacheDir', 'flushCompileCache'].map(name => ['node:' + prefix + '.' + name, 'call']))),
    ...Object.fromEntries(['threadCpuUsage', 'cpuUsage', 'chdir'].map(name => ['node:process.' + name, 'signature'])),
    ...Object.fromEntries(['publish', 'unsubscribe', 'unbindStore'].map(name =>
      ['node:diagnostics_channel.Channel.prototype.' + name, 'call'])),
    ...Object.fromEntries(['setImmediate', 'setTimeout'].flatMap(name => [
      ['node:timers.' + name + '[Symbol.for("nodejs.util.promisify.custom")]', 'getter'],
      ['node:timers.promises.' + name, 'call'],
      ['node:timers/promises.' + name, 'call'],
    ])),
  },
  'parity-buffer-limit': {
    'node:buffer.constants.MAX_LENGTH': 'value',
    'node:buffer.kMaxLength': 'value',
    'node:buffer.Buffer.alloc': 'call',
    'node:buffer.Buffer.allocUnsafe': 'call',
    'node:buffer.Buffer.allocUnsafeSlow': 'call',
    'node:buffer.Buffer.concat': 'call',
  },
}

// 共享契约含断言。额外的差分样本直接传回实际值，避免只比较脚本有没有抛异常。
const contracts = {
  'parity-http-keep-alive': ['http.createServer', 'http.Server.prototype.close', 'stream.duplexPair'],
  'parity-memory-http-keep-alive': ['http.createServer', 'http.Server.prototype.close', 'net.connect'],
  'parity-http-instance-fields': ['http.ServerResponse', 'http.ClientRequest', 'http.OutgoingMessage', 'http.Server'],
  'parity-histogram-analysis': ['perf_hooks.createHistogram', 'perf_hooks.importHistogram', 'perf_hooks.monitorEventLoopDelay'],
  'parity-webcrypto-supports': ['global.SubtleCrypto', 'crypto.webcrypto'],
  'parity-buffer-official': ['buffer.Buffer.from', 'buffer.Buffer.prototype.indexOf', 'string_decoder.StringDecoder.prototype.write'],
  'parity-core-official': ['assert.deepStrictEqual', 'events.EventEmitter.prototype.on', 'util.isDeepStrictEqual'],
  'parity-path-official': ['path.join', 'querystring.escape', 'url.pathToFileURL', 'url.fileURLToPath'],
  'parity-stream-official': ['stream.Readable', 'stream.Writable'],
  'parity-stream-interop': ['stream.Readable.prototype[Symbol.for("Stream.toAsyncStreamable")]',
    'stream.Writable.prototype[Symbol.asyncDispose]', 'stream.finished[Symbol.for("nodejs.util.promisify.custom")]',
    'stream/promises.finished', 'stream.pipeline'],
  'parity-module-hooks': ['module.wrap', 'module.globalPaths', 'module.constants', 'module.registerHooks', 'module.findPackageJSON'],
  'parity-module-instance': ['module.prototype.load', 'module.prototype.require', 'module.prototype.parent',
    'module.prototype.isPreloading', 'module.registerHooks'],
  'parity-vm-script': ['vm.Script', 'vm.createScript', 'vm.runInThisContext', 'vm.Script.prototype.runInThisContext',
    'vm.compileFunction', 'vm.constants'],
  'parity-v8-serialization': ['v8.serialize', 'v8.deserialize', 'v8.Serializer', 'v8.Deserializer',
    'v8.DefaultSerializer', 'v8.DefaultDeserializer', 'v8.Serializer.prototype.writeValue', 'v8.Deserializer.prototype.readValue'],
  'parity-repl-stream': ['repl.start', 'repl.REPLServer', 'repl.writer', 'repl.Recoverable',
    'repl.isValidSyntax', 'repl.REPLServer.prototype.complete'],
  'parity-http2-compat': ['http2.Http2ServerRequest', 'http2.Http2ServerResponse',
    'http2.Http2ServerResponse.prototype.setHeader', 'http2.Http2ServerResponse.prototype.writeHead',
    'http2.Http2ServerResponse.prototype.write', 'http2.Http2ServerResponse.prototype.end',
    'http2.Http2ServerResponse.prototype.createPushResponse'],
  'parity-test-snapshot': ['test.snapshot', 'test.test.snapshot'],
  'parity-memory-fs-streams': ['fs.createReadStream', 'fs.createWriteStream', 'fs.ReadStream',
    'fs.WriteStream', 'fs.Utf8Stream', 'fs.WriteStream.prototype.close'],
  'parity-module-types': ['module.stripTypeScriptTypes', 'module.Module.stripTypeScriptTypes'],
  'parity-memory-typescript': ['module.createRequire', 'module.registerHooks', 'module.stripTypeScriptTypes',
    'process.features.typescript', 'fs.writeFileSync'],
  'parity-memory-test-filter': ['test.run', 'test.test.run', 'test.describe'],
  'parity-dns-resolver': ['dns.Resolver', 'dns/promises.Resolver', 'dns.resolve4', 'dns.lookup',
    'dns/promises.lookup', 'dns/promises.resolve', 'dns.Resolver.prototype.getServers'],
  'parity-crypto-streams': ['crypto.Sign', 'crypto.Verify', 'crypto.Hash', 'crypto.Hmac',
    'crypto.createSign', 'crypto.createVerify', 'crypto.createHash', 'crypto.createHmac'],
  'parity-memory-test-run': ['test.run', 'test.test.run', 'test/reporters.tap', 'stream.Readable'],
  'parity-url-inspect': ['util.inspect', 'url.URL', 'url.URLSearchParams'],
  'parity-tls-finished-state': ['tls.TLSSocket.prototype.getFinished', 'tls.TLSSocket.prototype.getPeerFinished'],
  'parity-socket-properties': ['net.Socket', 'net.Socket.prototype.address', 'net.Socket.prototype.setNoDelay',
    'net.Socket.prototype.setKeepAlive', 'tls.TLSSocket'],
  'parity-http-stream-shape': ['http.OutgoingMessage', 'http.ClientRequest', 'http.ServerResponse',
    'http.IncomingMessage', 'http.Agent'],
  'parity-process-binding': ['global.process', 'global.Buffer', 'process.hrtime', 'process.hrtime.bigint',
    'process.emitWarning', 'async_hooks.asyncWrapProviders'],
  'parity-console-options': ['console.Console', 'console.Console.prototype.group', 'console.Console.prototype.count',
    'console.Console.prototype.time', 'diagnostics_channel.channel', 'process.emitWarning'],
  'parity-mock-functions': ['test.mock', 'test.test.mock'],
  'parity-mock-timers': ['test.mock', 'timers.setTimeout', 'timers.setInterval', 'timers.setImmediate',
    'timers/promises.setTimeout', 'timers/promises.scheduler.wait', 'global.AbortSignal'],
  'parity-timer-lifecycle': ['timers.setTimeout', 'timers.clearTimeout', 'timers.setImmediate', 'process.emitWarning'],
  'parity-console-table': ['console.Console.prototype.table', 'console.Console.prototype.groupCollapsed',
    'console.Console.prototype.log', 'diagnostics_channel.channel'],
  'parity-wasi': ['wasi.WASI', 'wasi.WASI.prototype.start', 'wasi.WASI.prototype.initialize',
    'wasi.WASI.prototype.finalizeBindings', 'wasi.WASI.prototype.getImportObject'],
  'parity-http2-settings': ['http2.constants', 'http2.getDefaultSettings', 'http2.getPackedSettings',
    'http2.getUnpackedSettings', 'http2.sensitiveHeaders'],
  'parity-cluster-primary': ['cluster.setupPrimary', 'cluster.setupMaster', 'cluster.Worker',
    'cluster.settings', 'cluster.isPrimary', 'cluster.disconnect', 'cluster.schedulingPolicy'],
  'parity-zlib-constructors': ['zlib.Deflate', 'zlib.Inflate', 'zlib.Gzip', 'zlib.Gunzip',
    'zlib.BrotliCompress', 'zlib.BrotliDecompress', 'zlib.ZstdCompress', 'zlib.ZstdDecompress'],
  'parity-hybrid-events': ['global.EventTarget', 'global.CustomEvent', 'global.MessageEvent',
    'worker_threads.MessagePort', 'worker_threads.BroadcastChannel', 'perf_hooks.performance'],
  'parity-inspect-events': ['util.inspect', 'global.Event', 'global.AbortSignal', 'http.MessageEvent',
    'http.CloseEvent', 'http.WebSocket', 'assert.AssertionError', 'tty.ReadStream.prototype.setRawMode'],
  'parity-webcrypto-types': ['global.Crypto', 'global.SubtleCrypto', 'global.CryptoKey', 'crypto.webcrypto',
    'crypto.subtle', 'crypto.getRandomValues', 'crypto.KeyObject', 'crypto.X509Certificate'],
  'parity-web-stream-inspect': ['util.inspect', 'stream/web.ReadableStream', 'stream/web.WritableStream',
    'stream/web.TransformStream', 'stream/web.TextEncoderStream', 'stream/web.CompressionStream'],
  'parity-port-cloning': ['worker_threads.markAsUncloneable', 'worker_threads.MessageChannel',
    'worker_threads.MessagePort.defaultMaxListeners', 'worker_threads.receiveMessageOnPort', 'global.structuredClone'],
  'parity-os-globals': ['os.arch', 'os.EOL', 'os.userInfo', 'global.Navigator', 'global.navigator', 'global.Performance'],
  'parity-inspect-web': ['util.inspect', 'util.TextEncoder', 'util.TextDecoder', 'buffer.Blob', 'buffer.File'],
  'parity-port-events': ['worker_threads.MessagePort.prototype.emit', 'worker_threads.MessageChannel',
    'worker_threads.BroadcastChannel', 'worker_threads.receiveMessageOnPort', 'events.getMaxListeners'],
  'parity-file-dispose': ['fs.exists[Symbol.for("nodejs.util.promisify.custom")]', 'fs/promises.opendir',
    'fs/promises.readFile', 'fs.Utf8Stream.prototype[Symbol.dispose]'],
  'parity-memory-file-dispose': ['fs.Dir.prototype[Symbol.dispose]', 'fs.Dir.prototype[Symbol.asyncDispose]',
    'fs.Utf8Stream.prototype[Symbol.dispose]', 'fs/promises.opendir', 'fs.exists'],
  'parity-test-reporters': ['test/reporters.dot', 'test/reporters.junit', 'test/reporters.spec',
    'test/reporters.tap', 'test/reporters.lcov'],
  'parity-socket-dispose': ['net.SocketAddress.parse', 'net.BlockList.prototype.addAddresses',
    'net.BlockList.prototype.check', 'net.Server.prototype[Symbol.for("nodejs.rejection")]',
    'tls.Server.prototype[Symbol.asyncDispose]', 'https.Server.prototype[Symbol.asyncDispose]',
    'http.Server.prototype[Symbol.for("nodejs.rejection")]', 'dgram.Socket.prototype[Symbol.asyncDispose]'],
  'parity-readline-official': ['readline.createInterface', 'readline/promises.createInterface', 'readline/promises.Readline'],
  'parity-timers-official': ['timers.clearTimeout', 'timers.clearImmediate', 'timers/promises.scheduler'],
  'parity-dom-event-options': ['global.Event', 'global.EventTarget', 'global.CustomEvent'],
  'parity-async-resource': ['async_hooks.AsyncResource', 'async_hooks.AsyncLocalStorage', 'events.EventEmitterAsyncResource'],
  'parity-async-continuation': ['async_hooks.AsyncLocalStorage.prototype.run', 'async_hooks.AsyncLocalStorage.prototype.getStore'],
  'parity-diagnostics-channel': ['diagnostics_channel.channel', 'diagnostics_channel.subscribe', 'diagnostics_channel.tracingChannel'],
  'parity-histogram-diff': ['perf_hooks.createHistogram', 'perf_hooks.importHistogram'],
  'parity-performance-official': ['perf_hooks.timerify', 'perf_hooks.PerformanceObserver', 'perf_hooks.performance.markResourceTiming'],
  'parity-runtime-modules': ['module.isBuiltin', 'module.builtinModules', 'module.SourceMap', 'module.getSourceMapsSupport',
    'module.setSourceMapsSupport', 'sea.isSea', 'tty.isatty', 'punycode.toASCII'],
}

function example(category, name, paths, source) {
  const id = category + '/' + name
  const apis = paths.map(path => path.startsWith('global.') ? path : 'node:' + path)
  return {
    id, category, filename: id + '.js', apis, source,
    modules: [...new Set(apis.map(path => path.split('.')[0]))],
  }
}

export async function differentialCases() {
  const cases = []
  // 独立授权目录中的两个测试共享同一依赖。目录之外和排除路径中的脚本一经运行即失败。
  const discovery = example('integration', 'test-discovery-files', ['test.run'], `
    const assert = require('node:assert/strict')
    const { run } = require('node:test')
    const names = []
    let summary
    for await (const { type, data } of run({ isolation: 'none', cwd: 'cases' })) {
      if (type === 'test:pass') names.push(data.name)
      if (type === 'test:summary') summary = data
    }
    assert.equal(summary.success, true)
    assert.deepEqual(names, ['first', 'second'])
    assert.equal(globalThis.discoveryLoads, 1)
    return names.join(',')
  `)
  discovery.mode = 'files'
  discovery.verifiedApis = ['node:test.run']
  discovery.verificationTypes = { 'node:test.run': 'call' }
  discovery.fixtures = Object.entries({
    'cases/first.test.cjs': "require('./helper'); require('node:test')('first', () => {})",
    'cases/sub/test/second.mjs': "import '../../helper.js'; import { test } from 'node:test'; test('second', () => {})",
    'cases/helper.js': 'globalThis.discoveryLoads = (globalThis.discoveryLoads ?? 0) + 1',
    'cases/ignored.js': "throw Error('not a test')",
    'cases/node_modules/test.js': "throw Error('dependency')",
    'outside.test.cjs': "throw Error('outside cwd')",
  }).map(([path, source]) => ({ path, base64: Buffer.from(source).toString('base64') }))
  cases.push(discovery)
  for (const [name, paths] of [
    ['worker-locks', ['worker_threads.locks', 'global.navigator']],
    ['worker-share-env', ['worker_threads.SHARE_ENV', 'worker_threads.Worker', 'worker_threads.postMessageToThread',
      'process.env']],
    ['worker-routing', ['worker_threads.postMessageToThread', 'worker_threads.Worker.prototype.threadId', 'process.on']],
  ]) {
    const source = await readFile(new URL('../test/host-contracts/parity-' + name + '.js', import.meta.url), 'utf8')
    cases.push(example('integration', name, paths, source + "\nreturn 'ok'"))
  }
  const workerStdio = await readFile(new URL('../test/host-contracts/parity-worker-stdio.js', import.meta.url), 'utf8')
  cases.push(example('integration', 'worker-stdio', [
    'worker_threads.Worker.prototype.stdin', 'worker_threads.Worker.prototype.stdout',
    'worker_threads.Worker.prototype.stderr', 'worker_threads.Worker.prototype.terminate', 'stream/consumers.buffer',
  ], workerStdio + "\nreturn 'ok'"))
  for (const name of new Set([...Object.keys(contracts), ...Object.keys(checks)])) {
    const host = hostFiles.has(name)
    const folder = host ? 'host-contracts' : 'contracts'
    const source = await readFile(new URL('../test/' + folder + '/' + name + '.js', import.meta.url), 'utf8')
    const paths = new Set(contracts[name])
    const verification = checks[name]
    for (const path of Object.keys(verification ?? {})) paths.add(path.replace(/^node:/, ''))
    const test = example('behavior', name, [...paths], source + "\nreturn 'ok'")
    if (name === 'parity-memory' || name.startsWith('parity-memory-')) test.mode = 'memory'
    if (host) test.mode = name === 'parity-path-component' ? 'links' : 'files'
    if (terminalCases.has(name)) test.mode = 'pty'
    if (name === 'parity-tls-finished-state') {
      test.measurement = {
        node: '未握手返回 undefined，销毁后返回 null',
        android: '未握手返回 undefined，销毁后返回 null',
      }
    }
    if (verification) {
      test.verifiedApis = Object.keys(verification)
      test.verificationTypes = verification
      if (contractBranches[name]) test.verifiedBranches = contractBranches[name]
    }
    cases.push(test)
    if (name === 'parity-returned-handles') {
      cases.push({ ...test, id: 'behavior/parity-memory-returned-handles', mode: 'memory' })
    }
  }
  cases.push(example('differential', 'events-order', ['events.EventEmitter.prototype.once', 'events.EventEmitter.prototype.emit'], `
    const { EventEmitter } = require('node:events')
    const bus = new EventEmitter()
    const key = Symbol('event')
    const trace = []
    bus.on(key, function(value) { trace.push([this === bus, value, bus.listenerCount(key)]) })
    bus.prependOnceListener(key, value => trace.push(value))
    const emitted = bus.emit(key, 'one')
    await Promise.resolve().then(() => bus.emit(key, 'two'))
    bus.removeAllListeners()
    return JSON.stringify([trace, emitted, bus.emit(key), bus.eventNames().length])
  `))
  cases.push(example('differential', 'return-types-and-errors', ['buffer.Buffer.from', 'buffer.Buffer.prototype.readUInt32LE',
    'path.parse', 'querystring.parse', 'timers/promises.setTimeout'], `
    const values = []
    const typed = require('node:querystring').parse('a=1&a=2&b=%E4%B8%AD')
    values.push([Object.getPrototypeOf(typed) === null, typed])
    const bytes = Buffer.from([0,128,255])
    values.push([Buffer.isBuffer(bytes), Array.from(bytes), bytes.toString('base64')])
    for (const run of [() => bytes.readUInt32LE(0), () => require('node:path').parse(null)]) {
      try { values.push(run()) } catch (error) { values.push([error.name, error.code]) }
    }
    const signal = AbortSignal.abort('cancel')
    try { await require('node:timers/promises').setTimeout(10, null, { signal }) }
    catch (error) { values.push([error.name, error.code, error.cause]) }
    return JSON.stringify(values)
  `))
  cases.push(example('differential', 'seeded-binary', ['buffer.Buffer.prototype.writeUInt32LE',
    'buffer.Buffer.prototype.readUInt32LE', 'buffer.Buffer.prototype.subarray', 'buffer.Buffer.prototype.indexOf'], `
    let state = 0x72656772
    const random = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const data = Buffer.alloc(32)
    const checks = []
    for (let round = 0; round < 256; round++) {
      const offset = random() % 29
      data.writeUInt32LE(random(), offset)
      const needle = data.subarray(offset, offset + 2)
      checks.push([data.readUInt32LE(offset), data.indexOf(needle, random() % 50 - 25), needle.toString('hex')])
    }
    return JSON.stringify(checks)
  `))
  cases.push(...await runtimeCases())
  cases.push(...forkCases())
  return cases
}
