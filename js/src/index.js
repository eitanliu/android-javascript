import './web-globals'
import { URL, URLSearchParams, URLPattern } from './node-url'
import buffer from '@jspm/core/nodelibs/buffer'
import events from './events'
import { asyncHooks } from './async-hooks'
import { domains } from './domain'
import constants from '@jspm/core/nodelibs/constants'
import { compression } from './compression'
import { cryptoModule } from './crypto'
import { coreModules } from './core'
import { stringDecoder } from './string-decoder'
import { streamModules } from './streams'
import { iteratorModules } from './iter'
import { timerPromises } from './timers'
import { beginTurn, endTurn, diagnosticModules, milestone, performance } from './diagnostics'
import { environment } from './environment'
import { structuredClone } from './transfer'
import { hasExited, sessionProcess } from './session-process'
import { processInfo } from './process-info'
import { childProcess, installChildProcesses } from './child-process'
import { startCommand } from './script-command'
import { sqliteModule } from './sqlite/selection'
import { connect, installTimers, queueCallback } from './bridge'
import { createLoader } from './modules'
import { installTestIsolation } from './test-isolation'
import { installModuleData } from './module-data'
import { diskVolumes, mountDirectory } from './file-mount'
import { attachMemory } from './memory-storage'
import { tryLockExclusive } from './memory-volume'
import { fileSystem, memoryFiles } from './files'
import { createFetch, Headers, Request, Response } from './fetch'
import { FormData } from './form-data'
import { httpClients } from './http'
import { installProxy } from './proxy'
import { httpServer } from './http-server'
import { http2 } from './http2-settings'
import { createHttp2Transport } from './http2-transport'
import { inspector, inspectorPromises } from './inspector'
import { installInspectorLoopback } from './inspector-loopback'
import { configureCluster } from './cluster'
import { wasi } from './wasi'
import { createVM } from './vm'
import { installVmModules } from './vm-modules'
import { v8 } from './v8-serialization'
import { v8Runtime } from './v8-runtime'
import { createCoverage } from './v8-coverage'
import { installReplLoader, repl } from './repl'
import { socketModules } from './sockets'
import { memoryPipes } from './memory-pipes'
import { dnsModules } from './dns'
import { webSockets } from './websocket'
import { installEventSource } from './event-source'
import { installWebStorage } from './web-storage'
import { storageFile } from './web-storage-file'
import { execute } from './execute'
import { accessors, constructorNames, lazy } from './properties'
import { BroadcastChannel, MessageChannel, MessagePort } from './message-channel'
import { workerThreads, startWorker } from './worker-threads'
import { mainThreadInspector } from './worker-inspector'
import { workerLocks } from './worker-locks'
import { installNavigatorLocks } from './navigator'
import { installWasmModules } from './wasm-modules'
import { installTypeScript } from './module-types'
import { installWorkerMemory } from './worker-memory'

function queueMicrotask(callback) {
  queueCallback('Microtask', callback)
}

function invalidCharacter(message = 'Invalid character') {
  throw new DOMException(message, 'InvalidCharacterError')
}

function binaryString(args) {
  if (!args.length) {
    throw Object.assign(new TypeError('The "input" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
  }
  return `${args[0]}`
}

function btoa(value) {
  const text = binaryString(arguments)
  if (/[^\x00-\xff]/.test(text)) invalidCharacter()
  return buffer.Buffer.from(text, 'latin1').toString('base64')
}

function atob(value) {
  let text = binaryString(arguments).replace(/[\t\n\f\r ]/g, '')
  if (text.length % 4 !== 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(text) &&
      text.replace(/={1,2}$/, '').length % 4 === 1) {
    invalidCharacter('The string to be decoded is not correctly encoded.')
  }
  if (text.length % 4 === 0) text = text.replace(/={1,2}$/, '')
  if (text.length % 4 === 1 || /[^a-zA-Z0-9+/]/.test(text)) invalidCharacter()
  return buffer.Buffer.from(text, 'base64').toString('latin1')
}

async function namedJson(name) {
  const bytes = await android.consumeNamedDataAsArrayBuffer(name)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)))
}

globalThis.installRuntime = async (sources, functions, system = {}) => {
  milestone('environment')
  delete globalThis.installRuntime
  if (system === null) system = await namedJson('runtime-environment')
  // Worker 的引导也在自身的事件循环中执行，第一次用户脚本求值不会重置这个起点。
  if (system.worker) milestone('loopStart')
  if (sources === null) sources = await namedJson('project-sources')
  const request = connect(await android.getNamedPort('runtime'))
  mainThreadInspector(request, system, inspector.Session)
  const host = Object.create(null)
  for (const name of functions) {
    host[name] = (...args) => request('call', [name, args]).promise
  }
  const timers = installTimers(request)
  timers.promises = timerPromises
  const custom = Symbol.for('nodejs.util.promisify.custom')
  for (const name of ['setTimeout', 'setImmediate']) {
    Object.defineProperty(timers[name], custom, { enumerable: true, get: () => timerPromises[name] })
  }
  accessors(timers, ['promises'])
  Object.assign(constants, NODE_PORTABLE_CONSTANTS, system.constants)
  installWorkerMemory(request, system)
  if (system.worker) system.sessionId = system.worker.pid
  const { process, os } = environment(system, constants)
  if (system.memoryFileLocks) host.tryLockExclusive = fd => tryLockExclusive(fs, fd, os.constants.errno)
  process.getActiveResourcesInfo = request.resources
  // Buffer 的参数范围取决于目标架构。实际分配仍由系统引擎和当前会话可用内存决定。
  const kMaxLength = ['arm', 'ia32'].includes(system.arch) ? 0x7fffffff : Number.MAX_SAFE_INTEGER
  Object.assign(buffer, {
    atob, btoa, kMaxLength,
    constants: { MAX_LENGTH: kMaxLength },
  })
  globalThis.Buffer = buffer.Buffer
  installWasmModules()
  installTypeScript(request)
  const zlib = compression(system.wasmCodecs, request)
  globalThis.performance ??= performance
  constructorNames({ URL, URLSearchParams, URLPattern, FormData, Headers, Request, Response }, true)
  for (const [name, value] of Object.entries({ URL, URLSearchParams, URLPattern })) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: false })
  }
  Object.assign(globalThis, {
    global: globalThis,
    self: globalThis,
    FormData, Headers, Request, Response, fetch: createFetch(request, zlib),
    btoa, atob,
    queueMicrotask, structuredClone, process,
    host: Object.freeze(host),
  })
  // 全局对象就绪后安装公开的流构造器，签名流和套接字继承相同的 Writable 与 Duplex。
  const streamIteration = system.experimentalStreamIter === true && process.execArgv.includes('--experimental-stream-iter')
  const streams = streamModules(buffer, zlib, streamIteration)
  if (streamIteration) Object.assign(streams, iteratorModules(streams.stream, zlib))
  const crypto = await cryptoModule(request)
  accessors(crypto.webcrypto, ['subtle'])
  accessors(crypto, ['webcrypto', 'subtle', 'getRandomValues'], { configurable: false })
  accessors(crypto, ['prng', 'pseudoRandomBytes', 'rng'], { enumerable: false, writable: true })
  Object.defineProperty(crypto, 'fips', { get: crypto.getFips, set: crypto.setFips })
  crypto.constants = NODE_CRYPTO_CONSTANTS
  if (system.tlsBoringSslVersion !== undefined) {
    const version = { value: system.tlsBoringSslVersion, enumerable: true, writable: false, configurable: false }
    Object.defineProperty(constants, 'OPENSSL_VERSION_NUMBER', version)
    Object.defineProperty(crypto.constants, 'OPENSSL_VERSION_NUMBER', version)
  }
  if (!globalThis.crypto) {
    Object.defineProperty(globalThis, 'crypto', { get: () => crypto.webcrypto, enumerable: true, configurable: true })
  }
  const volumes = diskVolumes(request, system)
  const fs = system.memoryFileSystem
    ? memoryFiles(sources, system.heapBytes, system.moduleLinks, system.wasmFiles,
      system.useProcessFileOwner && system.identity, request)
    : fileSystem(request, system.fileRoot)
  if (process.chdir.length !== 1) Object.defineProperty(process.chdir, 'length', { value: 1 })
  const moduleData = installModuleData(fs, request, system)
  for (const volume of volumes) mountDirectory(fs, volume, moduleData)
  if (system.memoryMounts?.length) await attachMemory(request, fs, system)
  for (const [name, value] of Object.entries(constants)) {
    // fs.constants 只包含 Node 公开的打开方式、文件类型和读写执行权限。
    // Android 的描述符控制位和 setuid 等特殊位仍保留在系统常量表中。
    if (volumes.length && /^O_(DIRECTORY|NOFOLLOW|DIRECT|LARGEFILE)$/.test(name)) fs.constants[name] = value
    else if (/^(?:O_(?!ACCMODE$|CLOEXEC$)|S_I[FRWX]|UV_FS_|UV_DIRENT_)/.test(name)) fs.constants[name] ??= value
  }
  for (const resolve of [fs.realpath, fs.realpathSync]) resolve.native ??= resolve.bind(fs)
  let warnedAccess = false
  for (const name of ['F_OK', 'R_OK', 'W_OK', 'X_OK']) {
    const value = fs.constants[name]
    Object.defineProperty(fs, name, {
      configurable: false,
      enumerable: false,
      get() {
        if (!warnedAccess && !process.noDeprecation) {
          warnedAccess = true
          process.emitWarning('fs.' + name + ' is deprecated, use fs.constants.' + name + ' instead',
            'DeprecationWarning', 'DEP0176')
        }
        return value
      },
    })
  }
  accessors(fs, ['promises', 'Utf8Stream'])
  accessors(fs, ['ReadStream', 'WriteStream', 'FileReadStream', 'FileWriteStream'], { writable: true })
  const recorder = createCoverage(fs, system)
  const coverage = system.coverageDirectory == null ? undefined : recorder
  const checkpoint = sessionProcess(process, os, fs, request, system.resources, coverage)
  if (system.childProcesses) installChildProcesses(request, os.constants, system.nativeChildSignals)
  processInfo(process, os, request, system)
  const pipes = system.memoryFileSystem ? memoryPipes(fs, os.constants.errno) : undefined
  const sockets = socketModules(request, system, 'socket', pipes)
  const diagnosticNet = system.inspectorLoopback ? socketModules(request, {}, 'inspectorSocket').net : sockets.net
  installInspectorLoopback(diagnosticNet, inspector, inspectorPromises, system.inspectorLoopback)
  Object.assign(http2, createHttp2Transport(sockets.net, sockets.tls, http2, fs))
  Object.assign(v8, v8Runtime, recorder.api)
  accessors(sockets.net, ['BlockList', 'SocketAddress'])
  constants.defaultCoreCipherList = sockets.tls.DEFAULT_CIPHERS
  crypto.constants.defaultCoreCipherList = constants.defaultCoreCipherList
  crypto.constants.defaultCipherList = constants.defaultCoreCipherList
  const dns = dnsModules(request, system.dnsServers)
  const webSocket = webSockets(request)
  Object.assign(globalThis, webSocket)
  if (system.experimentalEventSource === true && process.execArgv.includes('--experimental-eventsource')) {
    installEventSource()
  }
  let storage
  if (system.experimentalWebStorage === true && process.execArgv.includes('--experimental-webstorage')) {
    if (system.localStorageFile === true) {
      storage = storageFile(request)
      request.flushWebStorage = storage.flush
    }
    installWebStorage(storage?.state)
  }
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    value: BroadcastChannel, configurable: true, writable: true,
  })
  globalThis.MessageChannel ??= MessageChannel
  globalThis.MessagePort ??= MessagePort
  const { http, https } = httpClients(request, httpServer(sockets.tls, true))
  Object.assign(http, httpServer(sockets.net, false), webSocket)
  accessors(http, ['WebSocket', 'CloseEvent', 'MessageEvent', 'maxHeaderSize'])
  accessors(http, ['globalAgent'], { writable: true })
  installProxy(http, https)
  const loadDomain = domains(process)
  const sqlite = sqliteModule(request, system, fs)
  const locks = workerLocks(request, system.worker?.threadId ?? 0)
  installNavigatorLocks(locks)
  const vm = createVM(request)
  if (system.experimentalVmModules === true && process.execArgv.includes('--experimental-vm-modules')) {
    installVmModules(vm)
  }
  const loader = createLoader(sources, {
    ...coreModules(constants, sockets.net.Socket, request, system.pseudoTerminal),
    ...streams,
    ...diagnosticModules,
    ...sockets,
    get domain() {
      return loadDomain()
    },
    get dns() {
      return dns.callbacks()
    },
    get 'dns/promises'() {
      return dns.promises()
    },
    buffer, events, process, os, timers, crypto, zlib,
    child_process: childProcess,
    sqlite: sqlite.api,
    worker_threads: Object.assign(await workerThreads(request, system), { locks }),
    async_hooks: asyncHooks,
    string_decoder: stringDecoder,
    fs, 'fs/promises': fs.promises,
    http, https, http2, wasi, vm, v8,
    inspector, 'inspector/promises': inspectorPromises,
    get repl() {
      loadDomain()
      return repl
    },
    get cluster() {
      return configureCluster(process, system.childProcesses)
    },
    'timers/promises': timerPromises,
  }, system.memoryFileSystem, system.resources, system.moduleLinks, system.nativeAddons, moduleData, coverage,
    system.testFileAccess, volumes.length > 0, system.preserveMemoryFileCalls)
  if (system.experimentalTestModuleMocks === true && process.execArgv.includes('--experimental-test-module-mocks')) {
    loader.installModuleMocks()
  }
  // 全局绑定可以由脚本替换，模块本身继续持有会话创建时的原对象。
  accessors(globalThis, ['process', 'Buffer'], { enumerable: false, writable: true })
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(globalThis))) {
    if (descriptor.enumerable && descriptor.configurable && /^[A-Z]/.test(name) &&
        typeof descriptor.value === 'function' && descriptor.value.prototype) {
      Object.defineProperty(globalThis, name, { enumerable: false })
    }
  }
  lazy(crypto.constants, 'defaultCipherList', () => constants.defaultCoreCipherList, true)
  globalThis.require = loader.require
  installReplLoader(loader)
  installTestIsolation(system, request)
  if (system.worker) globalThis.startWorker = () => startWorker(system.worker, request, loader)
  if (system.scriptCommand) globalThis.startCommand = () => startCommand(request, loader, host)
  globalThis.evaluateScript = async (source, body = false) => {
    milestone('loopStart')
    beginTurn()
    try {
      if (storage) await storage.refresh()
      const plan = loader.prepare(source)
      const result = await (body || plan ? execute(plan?.source ?? source, loader.execute, plan) : (0, eval)(source))
      if (!hasExited()) return typeof result === 'object' ? JSON.stringify(result) : String(result)
    } catch (error) {
      if (!hasExited()) throw error
    } finally {
      try {
        const pending = !hasExited() && checkpoint()
        if (pending) await pending
        if (!hasExited() && storage) await storage.flush()
        if (!hasExited() && sqlite.flush) await sqlite.flush()
        if (!hasExited() && coverage) await coverage.flush()
        if (!hasExited() && request.flushMemory) await request.flushMemory()
      } finally {
        endTurn()
      }
    }
    // 退出由宿主销毁 isolate，并把退出码交给调用方。即使脚本捕获了异常也不再交付求值结果。
    return new Promise(() => {})
  }
  milestone('bootstrapComplete')
  return 'ready'
}
