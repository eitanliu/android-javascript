import { readFile } from 'node:fs/promises'
import { inspectorEventFlags, inspectorResourceFlag } from './protocol.mjs'
import { includeMemberEvidence } from './declaration-evidence.mjs'

// 只登记脚本实际调用或断言的公开路径。模块别名、未调用的继承方法和未启用的实验分支不随之计入。
function paths(module, type, names) {
  return Object.fromEntries(names.split(' ').map(name => ['node:' + module + '.' + name, type]))
}

function inspectorEvents(module) {
  const session = module + '.Session'
  const proto = session + '.prototype'
  return {
    ...paths(module, 'call', 'url'),
    ...paths(module, 'error', 'waitForDebugger Network DOMStorage'),
    ...paths(module, 'event', 'console'),
    ...paths(module, 'warning', 'NetworkResources'),
    ...paths(module, 'constructor', 'Session'),
    ...paths(session, 'constructor', 'EventEmitterAsyncResource'),
    ...paths(session, 'call', 'init getEventListeners getMaxListeners setMaxListeners listenerCount'),
    ...paths(session, 'event', 'once on addAbortListener errorMonitor'),
    ...paths(session, 'value', 'EventEmitter usingDomains captureRejections captureRejectionSymbol defaultMaxListeners'),
    ...paths(session, 'value', 'kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
    ...paths(proto, 'call', 'connect disconnect post setMaxListeners getMaxListeners listenerCount'),
    ...paths(proto, 'call', 'removeListener off removeAllListeners listeners rawListeners eventNames'),
    ...paths(proto, 'event', 'emit addListener on prependListener once prependOnceListener'),
    ...paths(proto, 'error', 'connectToMainThread'),
  }
}

export const runtimeEvidence = {
  'parity-http-header-coercion': {
    ...paths('http', 'call', 'validateHeaderName validateHeaderName.withoutStackTrace validateHeaderValue validateHeaderValue.withoutStackTrace'),
    'node:http.OutgoingMessage': 'constructor',
    'node:http.OutgoingMessage.prototype.pipe': 'error',
    'node:stream.isReadable': 'call',
  },
  'parity-argument-boundaries': {
    ...paths('timers/promises', 'call', 'setImmediate setTimeout'),
    'node:timers/promises.scheduler': 'value',
    'node:timers/promises.setInterval': 'error',
    ...paths('process', 'error', 'cpuUsage threadCpuUsage'),
    ...paths('util', 'constructor', 'MIMEParams MIMEType'),
    ...paths('util', 'call', 'MIMEParams.prototype.set MIMEParams.prototype.get MIMEParams.prototype.toString'),
  },
  'parity-call-sites': {
    'node:util.getCallSites': 'call',
    'node:sys.getCallSites': 'call',
    'node:module.getSourceMapsSupport': 'call',
    'node:module.setSourceMapsSupport': 'call',
  },
  'parity-platform-arguments': {
    'node:crypto.setEngine': 'error',
    'node:util.convertProcessSignalToExitCode': 'call',
  },
  'parity-repl-context': {
    'node:repl.start': 'call',
    'node:repl.REPLServer': 'constructor',
    'node:vm.isContext': 'call',
  },
  'parity-repl-history': {
    'node:repl.start': 'call',
    'node:repl.REPLServer.prototype.setupHistory': 'call',
  },
  'parity-inspector-worker': {
    'node:worker_threads.Worker': 'constructor',
    ...paths('inspector.Session.prototype', 'call', 'connectToMainThread post disconnect'),
    ...paths('inspector/promises.Session.prototype', 'call', 'connectToMainThread post disconnect'),
  },
  'parity-worker-blob': {
    'node:worker_threads.Worker': 'constructor',
    'node:worker_threads.Worker.prototype.postMessage': 'event',
    'node:worker_threads.Worker.prototype.terminate': 'call',
    'node:buffer.Blob': 'constructor',
    'node:buffer.File': 'constructor',
    ...paths('buffer.Blob.prototype', 'call', 'slice text bytes'),
    ...paths('buffer.Blob.prototype', 'getter', 'type size'),
    ...paths('buffer.File.prototype', 'getter', 'name lastModified'),
  },
  'parity-worker-delivery': {
    'node:worker_threads.Worker': 'constructor',
    'node:worker_threads.Worker.prototype.postMessage': 'event',
    'node:worker_threads.Worker.prototype.terminate': 'call',
  },
  'parity-worker-lifecycle': {
    'node:worker_threads.Worker': 'constructor',
    ...paths('worker_threads.Worker.prototype', 'call', 'eventNames listenerCount terminate'),
    ...paths('worker_threads.Worker.prototype', 'event', 'on postMessage'),
    ...paths('worker_threads.Worker.prototype', 'getter', 'threadId threadName'),
    'node:worker_threads.Worker.prototype[Symbol.asyncDispose]': 'call',
    'node:diagnostics_channel.channel': 'call',
    'node:diagnostics_channel.Channel.prototype.subscribe': 'event',
    'node:diagnostics_channel.Channel.prototype.unsubscribe': 'call',
    'node:events.once': 'call',
    'node:process.once': 'event',
  },
  'parity-http2-frames': {
    'node:http2.connect': 'call',
    'node:http2.sensitiveHeaders': 'value',
    'node:stream.Duplex': 'constructor',
    'node:stream.Duplex.prototype.push': 'call',
    'node:events.once': 'call',
    'node:process.nextTick': 'call',
  },
  'parity-http2-extensions': {
    ...paths('http2', 'call', 'connect createServer createSecureServer'),
    'node:stream.duplexPair': 'call',
    'node:events.once': 'call',
  },
  'parity-http2-session': {
    ...paths('http2', 'call', 'connect performServerHandshake createServer createSecureServer'),
    'node:http2.connect[Symbol.for("nodejs.util.promisify.custom")]': 'call',
    ...paths('http2.constants', 'value', 'NGHTTP2_SESSION_CLIENT NGHTTP2_SESSION_SERVER NGHTTP2_CANCEL'),
    'node:http2.Http2ServerRequest.prototype.on': 'event',
    'node:http2.Http2ServerRequest.prototype.url': 'getter',
    ...paths('http2.Http2ServerResponse.prototype', 'call', 'writeHead addTrailers end'),
    'node:stream.duplexPair': 'call',
    'node:events.once': 'call',
    'node:util.promisify': 'call',
    'node:util.promisify.custom': 'value',
  },
  'parity-http2-flow-control': {
    ...paths('http2', 'call', 'connect performServerHandshake'),
    'node:http2.constants.NGHTTP2_CANCEL': 'value',
    'node:stream.duplexPair': 'call',
    'node:events.once': 'call',
  },
  'parity-inspector-events': {
    ...inspectorEvents('inspector'),
    ...inspectorEvents('inspector/promises'),
  },
  'parity-inspector-network-resource': {
    ...paths('inspector', 'call', 'NetworkResources Session.prototype.connect Session.prototype.post Session.prototype.disconnect'),
    ...paths('inspector/promises', 'call', 'NetworkResources Session.prototype.connect Session.prototype.post Session.prototype.disconnect'),
  },
  'parity-inspector-protocol': {
    ...paths('inspector', 'event', 'Network DOMStorage'),
    ...paths('inspector/promises', 'event', 'Network DOMStorage'),
    ...paths('inspector.Session.prototype', 'call', 'connect post disconnect'),
    ...paths('inspector/promises.Session.prototype', 'call', 'connect post disconnect'),
    ...paths('inspector.Session.prototype', 'event', 'on'),
    ...paths('inspector/promises.Session.prototype', 'event', 'on'),
  },
  'parity-inspector-session': {
    ...paths('inspector', 'value', 'console Network NetworkResources DOMStorage'),
    ...paths('inspector/promises', 'value', 'console Network NetworkResources DOMStorage'),
    'node:inspector.Session': 'constructor',
    'node:inspector/promises.Session': 'constructor',
    ...paths('inspector.Session.prototype', 'call', 'connect post disconnect'),
    ...paths('inspector/promises.Session.prototype', 'call', 'connect post disconnect'),
    // 回调会话实收通知。Promise 会话只保证注册成功，网络检查关闭时不应收到对应事件。
    'node:inspector.Session.prototype.on': 'event',
    'node:inspector/promises.Session.prototype.on': 'call',
    'node:events.EventEmitter': 'prototype',
  },
  'parity-v8-runtime': {
    // 普通启动状态下的对象身份、isBuildingSnapshot 和注册失败，不代表能够生成启动快照。
    'node:v8.startupSnapshot': 'value',
  },
  'parity-v8-coverage-idle': {
    ...paths('v8', 'call', 'takeCoverage stopCoverage'),
  },
  'parity-memory-test-isolation': {
    'node:test.run': 'call',
  },
  'parity-memory-v8-coverage': {
    'node:v8.takeCoverage': 'call',
  },
  'parity-data-json': {
    'node:module.registerHooks': 'call',
  },
  'parity-memory-module-manifest': {
    'node:module.findPackageJSON': 'call',
    'node:module.register': 'error',
  },
  'parity-memory-module-register': {
    'node:module.register': 'error',
    'node:module.registerHooks': 'call',
  },
  'parity-module-register': {
    ...paths('module', 'call', 'register Module.register registerHooks'),
    ...paths('worker_threads', 'value', 'isMainThread isInternalThread parentPort'),
    'node:path.basename': 'call',
  },
  'parity-memory-module-register-files': {
    'node:module.register': 'call',
    ...paths('fs', 'call', 'mkdtempSync realpathSync writeFileSync readFileSync rmSync'),
    'node:url.pathToFileURL': 'call',
    'global.URL': 'constructor',
    'global.TextDecoder': 'constructor',
  },
  'parity-source-map-ranges': {
    'node:module.SourceMap': 'constructor',
    ...paths('module', 'call', 'SourceMap.prototype.findEntry SourceMap.prototype.findOrigin findSourceMap'),
    ...paths('module', 'getter', 'SourceMap.prototype.payload SourceMap.prototype.lineLengths'),
  },
  'parity-vm-compile-context': {
    ...paths('vm', 'call', 'createContext compileFunction runInContext'),
  },
  'parity-vm-context': {
    'node:vm.Script': 'constructor',
    ...paths('vm', 'call', 'createContext isContext runInContext runInNewContext createScript'),
    ...paths('vm.Script.prototype', 'call', 'runInContext runInNewContext'),
  },
  'parity-module-register-vm': {
    'node:module.register': 'call',
    'node:vm.runInNewContext': 'call',
  },
  'parity-vm-completion': {
    'node:vm.Script': 'constructor',
    ...paths('vm', 'call', 'createContext runInContext Script.prototype.runInContext'),
  },
  'parity-vm-descriptors': {
    ...paths('vm', 'call', 'createContext runInContext'),
  },
  'parity-vm-boxed': {
    ...paths('vm', 'call', 'createContext runInContext runInNewContext'),
  },
  'parity-worker-data-url': {
    'node:worker_threads.Worker': 'constructor',
    ...paths('worker_threads.Worker.prototype', 'event', 'once on'),
    'node:worker_threads.Worker.prototype.terminate': 'call',
    'node:worker_threads.isMainThread': 'value',
    'node:worker_threads.workerData': 'value',
  },
  'parity-vm-scope': {
    'node:vm.Script': 'constructor',
    ...paths('vm', 'call', 'createContext runInContext Script.prototype.runInContext'),
  },
  'parity-move-message-port': {
    'node:worker_threads.MessageChannel': 'constructor',
    ...paths('worker_threads', 'call', 'moveMessagePortToContext MessagePort.prototype.postMessage MessagePort.prototype.close'),
    ...paths('vm', 'call', 'createContext runInContext'),
  },
  'parity-vm-port-ownership': {
    'node:worker_threads.MessageChannel': 'constructor',
    ...paths('worker_threads', 'call', 'moveMessagePortToContext MessagePort.prototype.close'),
    'node:events.once': 'call',
    ...paths('vm', 'call', 'createContext runInContext'),
  },
  'parity-inspector-lifecycle': {
    'node:inspector.Session': 'constructor',
    'node:inspector/promises.Session': 'constructor',
    ...paths('inspector.Session.prototype', 'call', 'connect disconnect post'),
    ...paths('inspector/promises.Session.prototype', 'call', 'connect disconnect post'),
  },
}

// host-contracts 的同名文件验证真正的本地加载，必须与仅验证注册失败的契约分开。
const hostFiles = new Map([
  ['parity-memory-test-isolation', 'parity-memory-test-isolation'],
  ['parity-repl-context', 'parity-repl-context'],
  ['parity-repl-history', 'parity-repl-history'],
  ['parity-memory-v8-coverage', 'parity-memory-v8-coverage'],
  ['parity-inspector-worker', 'parity-inspector-worker'],
  ['parity-inspector-protocol', 'parity-inspector-protocol'],
  ['parity-inspector-network-resource', 'parity-inspector-network-resource'],
  ['parity-worker-blob', 'parity-worker-blob'],
  ['parity-worker-delivery', 'parity-worker-delivery'],
  ['parity-worker-lifecycle', 'parity-worker-lifecycle'],
  ['parity-module-register', 'parity-module-register'],
  ['parity-memory-module-register-files', 'parity-memory-module-register'],
  ['parity-vm-context', 'parity-vm-context'],
  ['parity-vm-compile-context', 'parity-vm-compile-context'],
  ['parity-module-register-vm', 'parity-module-register-vm'],
  ['parity-vm-completion', 'parity-vm-completion'],
  ['parity-vm-descriptors', 'parity-vm-descriptors'],
  ['parity-vm-boxed', 'parity-vm-boxed'],
  ['parity-worker-data-url', 'parity-worker-data-url'],
  ['parity-vm-scope', 'parity-vm-scope'],
  ['parity-move-message-port', 'parity-move-message-port'],
  ['parity-vm-port-ownership', 'parity-vm-port-ownership'],
])

export async function runtimeCases() {
  const cases = []
  for (const [name, verificationTypes] of Object.entries(runtimeEvidence)) {
    const host = hostFiles.get(name)
    const category = host ? 'integration' : 'behavior'
    const folder = host ? 'host-contracts' : 'contracts'
    const filename = (host ?? name) + '.js'
    const source = await readFile(new URL('../test/' + folder + '/' + filename, import.meta.url), 'utf8')
    const apis = Object.keys(verificationTypes)
    const item = {
      id: category + '/' + name, category, filename: folder + '/' + filename,
      apis, verifiedApis: apis, verificationTypes,
      modules: [...new Set(apis.map(api => api.split('.')[0]))],
      source: source + "\nreturn 'ok'",
    }
    if (name.startsWith('parity-memory-')) item.mode = 'memory'
    if (name === 'parity-repl-history') item.mode = 'files'
    if (name === 'parity-repl-context') {
      item.verifiedBranches = {
        'node:repl.start': 'isolated-default-eval',
        'node:repl.REPLServer': 'isolated-default-eval',
      }
    }
    if (name === 'parity-inspector-worker') item.mode = 'worker-inspector'
    if (name === 'parity-inspector-protocol') item.flags = [...inspectorEventFlags]
    if (name === 'parity-inspector-network-resource') item.flags = [inspectorResourceFlag]
    if (name === 'parity-inspector-events' || name === 'parity-inspector-protocol') {
      // 清单只收录域对象。按两份用例共同核验的实际成员关联错误和通知，实验开关单独记录。
      item.verifiedBranches = {
        'node:inspector.Network': 'Network.loadingFinished',
        'node:inspector.DOMStorage': 'DOMStorage.domStorageItemsCleared',
        'node:inspector/promises.Network': 'Network.loadingFinished',
        'node:inspector/promises.DOMStorage': 'DOMStorage.domStorageItemsCleared',
      }
    }
    if (name === 'parity-inspector-events' || name === 'parity-inspector-network-resource') {
      item.verifiedBranches = {
        ...item.verifiedBranches,
        'node:inspector.NetworkResources': 'NetworkResources.put',
        'node:inspector/promises.NetworkResources': 'NetworkResources.put',
      }
    }
    if (name === 'parity-memory-v8-coverage') {
      item.coverageDirectory = 'coverage'
      item.measurement = { node: 'V8 原生覆盖计数', android: '项目模块源码插桩计数' }
    }
    cases.push(includeMemberEvidence(item))
  }
  return cases
}
