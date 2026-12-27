import EventEmitter from '@jspm/core/nodelibs/events'
import { Writable, Readable } from '@jspm/core/nodelibs/stream'
import { diagnosticModules, performance } from './diagnostics'
import { installEnvironmentGlobals } from './web-globals'
import { umask } from './file-metadata'
import { accessors, lazy } from './properties'
import { processConfiguration } from './signals'
import { queueCallback } from './bridge'
import { invalidArgumentType, processOperations } from './platform-operations'
import { configureArguments, warningsSuppressed } from './startup-options'
import { bindStandardOutput, standardStream } from './standard-output'

function output(write) {
  return new Writable({
    write(chunk, encoding, done) {
      write(chunk.toString())
      done()
    },
  })
}

function hrtime(since) {
  const elapsed = Math.floor(performance.now() * 1e6)
  const seconds = Math.floor(elapsed / 1e9)
  const nanos = elapsed - seconds * 1e9
  if (since === undefined) return [seconds, nanos]
  if (!Array.isArray(since)) invalidArgumentType('time', 'an instance of Array', since)
  if (since.length !== 2) {
    throw Object.assign(new RangeError('The value of "time" is out of range. It must be 2. Received ' + since.length), {
      code: 'ERR_OUT_OF_RANGE',
    })
  }
  const secondsDiff = seconds - since[0]
  const nanosDiff = nanos - since[1]
  return nanosDiff < 0 ? [secondsDiff - 1, nanosDiff + 1e9] : [secondsDiff, nanosDiff]
}
hrtime.bigint = () => BigInt(Math.floor(performance.now() * 1e6))

class SessionProcess extends EventEmitter {}
Object.defineProperty(SessionProcess, 'name', { value: 'process' })

function warningEmitter(owner) {
  return function emitWarning(warning, type, code, ctor) {
    if (owner.noDeprecation && type === 'DeprecationWarning') return
    let detail
    if (type && typeof type === 'object' && !Array.isArray(type)) {
      ctor = type.ctor
      code = type.code
      if (typeof type.detail === 'string') detail = type.detail
      type = type.type || 'Warning'
    } else if (typeof type === 'function') {
      ctor = type
      type = undefined
      code = undefined
    }
    if (type !== undefined && typeof type !== 'string') invalidArgumentType('type', 'of type string', type)
    if (typeof code === 'function') {
      ctor = code
      code = undefined
    } else if (code !== undefined && typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
    if (typeof warning === 'string') {
      warning = new Error(warning)
      warning.name = type || 'Warning'
      if (code !== undefined) warning.code = code
      if (detail !== undefined) warning.detail = detail
      Error.captureStackTrace?.(warning, typeof ctor === 'function' ? ctor : emitWarning)
    } else if (!(warning instanceof Error)) {
      invalidArgumentType('warning', 'of type string or an instance of Error', warning)
    }
    if (warning.name === 'DeprecationWarning') {
      if (owner.noDeprecation) return
      if (owner.throwDeprecation) return owner.nextTick(() => { throw warning })
    }
    owner.nextTick(() => {
      const trace = owner.traceProcessWarnings || owner.traceDeprecation && warning.name === 'DeprecationWarning'
      if (trace && !warningsSuppressed(owner)) {
        const prefix = '(' + owner.release.name + ':' + owner.pid + ') ' + (warning.code ? '[' + warning.code + '] ' : '')
        const detail = warning.detail ? '\n' + warning.detail : ''
        owner.stderr.write(prefix + (warning.stack || Error.prototype.toString.call(warning)) + detail + '\n')
      }
      if (!owner.emit('warning', warning) && !trace && !warningsSuppressed(owner)) {
        console.warn(Error.prototype.toString.call(warning))
      }
    })
  }
}

function releaseInfo(process, enabled) {
  const target = enabled ? NODE_TARGET_RELEASE : undefined
  const release = target ? { ...target.release } : { name: 'android-javascript' }
  const versions = target ? { node: target.node } : {}
  // 与 Node 一致，字段可枚举、可重定义，普通赋值不会替换发行信息。
  for (const object of [release, versions]) {
    for (const key of Object.keys(object)) Object.defineProperty(object, key, { writable: false })
  }
  for (const [key, value] of Object.entries({ version: target?.version ?? '', versions, release })) {
    Object.defineProperty(process, key, { value, enumerable: true, configurable: true })
  }
}

export function environment({
  arch = 'unknown', release = '', parallelism = 1, heapBytes = 0, priority = 0, sessionId = 1, tlsAlpn = false, tlsBoringSslVersion,
  useNodeReleaseMetadata = false, noProcessWarnings = false, experimentalStreamIter = false, experimentalVmModules = false,
  experimentalTestModuleMocks = false, experimentalEventSource = false, experimentalWebStorage = false, worker, identity,
}, constants) {
  const uptime = () => performance.now() / 1000
  const account = identity?.uid === undefined ? undefined : identity
  const process = Object.assign(processConfiguration(new SessionProcess()), {
    ...processOperations(),
    env: Object.create(null),
    argv: ['android-javascript'],
    argv0: 'android-javascript',
    execArgv: [],
    execPath: '/android-javascript',
    arch, platform: 'android', title: 'android-javascript',
    ppid: 0,
    features: {
      inspector: false, debug: false, uv: false, ipv6: true,
      tls: true, tls_alpn: tlsAlpn, tls_sni: true, tls_ocsp: false, openssl_is_boringssl: tlsBoringSslVersion !== undefined,
      cached_builtins: false, require_module: true, quic: false, typescript: 'strip',
    },
    constrainedMemory: () => heapBytes,
    ref(value) {
      const ref = value?.[Symbol.for('nodejs.ref')] || value?.ref
      if (typeof ref === 'function') Reflect.apply(ref, value, [])
    },
    unref(value) {
      const unref = value?.[Symbol.for('nodejs.unref')] || value?.unref
      if (typeof unref === 'function') Reflect.apply(unref, value, [])
    },
    openStdin() {
      this.stdin.resume()
      return this.stdin
    },
    cwd: () => '/',
    nextTick(fn, ...args) {
      queueCallback('TickObject', fn, args)
    },
    hrtime, uptime, umask,
    memoryUsage: () => ({ heapTotal: heapBytes }),
  })
  process.emitWarning = warningEmitter(process)
  const argv = noProcessWarnings ? ['--no-warnings'] : []
  if (experimentalStreamIter) argv.push('--experimental-stream-iter')
  if (experimentalVmModules) argv.push('--experimental-vm-modules')
  if (experimentalTestModuleMocks) argv.push('--experimental-test-module-mocks')
  if (experimentalEventSource) argv.push('--experimental-eventsource')
  if (experimentalWebStorage) argv.push('--experimental-webstorage')
  configureArguments(process, worker?.execArgv ?? argv, worker?.warningOptions)
  releaseInfo(process, useNodeReleaseMetadata)
  installEnvironmentGlobals(diagnosticModules.perf_hooks, { arch, parallelism, version: process.version })
  Object.defineProperties(process, {
    pid: { value: sessionId, enumerable: true, configurable: true },
    arch: { writable: false },
    platform: { writable: false },
    argv0: { writable: false, configurable: false },
    features: { writable: false, configurable: false },
    [Symbol.toStringTag]: { value: 'process', writable: true },
  })
  accessors(process.features, ['cached_builtins', 'require_module', 'quic', 'typescript'])
  // 保存引擎原有的输出端。会话安装 Node 控制台后仍使用独立的宿主日志通道，避免再次进入 console。
  const print = console.log.bind(console)
  const report = console.error.bind(console)
  if (!worker) bindStandardOutput(process)
  lazy(process, 'stdout', () => standardStream(1, output(text => print(text.replace(/\n$/, '')))))
  lazy(process, 'stderr', () => standardStream(2, output(text => report(text.replace(/\n$/, '')))))
  lazy(process, 'stdin', () => standardStream(0, Readable.from([])))
  const group = pattern => Object.fromEntries(Object.entries(constants).filter(([key]) => pattern.test(key)))
  const os = {
    arch: () => arch,
    machine: () => arch,
    platform: () => process.platform,
    type: () => 'Linux',
    release: () => release,
    version: () => ('Android ' + release).trim(),
    endianness: () => new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 'LE' : 'BE',
    EOL: '\n', devNull: '/dev/null',
    homedir: () => String(process.env.HOME ?? '/'),
    tmpdir() {
      const path = String(process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp')
      return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
    },
    hostname: () => 'localhost',
    userInfo(options) {
      // 只转换已授权的用户名和会话目录。系统身份变更会更新同一份快照。
      const option = options?.encoding
      const encoding = typeof option === 'string' ? option.toLowerCase() : undefined
      const encode = value => {
        if (encoding === 'buffer') return Buffer.from(value)
        if (encoding && Buffer.isEncoding(encoding)) return Buffer.from(value).toString(encoding)
        return value
      }
      return {
        uid: account?.uid ?? -1, gid: account?.gid ?? -1,
        username: encode(account?.username || 'sandbox'), homedir: encode('/'), shell: null,
      }
    },
    availableParallelism: () => parallelism,
    getPriority(pid = 0) {
      if (pid !== 0 && pid !== sessionId) throw Object.assign(new Error('Host PID access denied'), { code: 'EACCES' })
      return priority
    },
    networkInterfaces: () => ({}),
    cpus: () => [],
    loadavg: () => [0, 0, 0],
    totalmem: () => heapBytes,
    freemem: () => 0,
    uptime: () => uptime(),
    constants: {
      UV_UDP_REUSEADDR: constants.UV_UDP_REUSEADDR, dlopen: group(/^RTLD_/),
      signals: group(/^SIG[A-Z0-9]+$/), errno: group(/^E[A-Z0-9]+$/), priority: group(/^PRIORITY_/),
    },
  }
  for (const field of ['EOL', 'devNull']) Object.defineProperty(os, field, { writable: false })
  // 转换时调用原查询函数。uptime 和 freemem 等动态值不能在初始化时缓存。
  for (const name of [
    'arch', 'availableParallelism', 'endianness', 'freemem', 'homedir', 'hostname', 'machine',
    'platform', 'release', 'tmpdir', 'totalmem', 'type', 'uptime', 'version',
  ]) {
    const query = os[name]
    query[Symbol.toPrimitive] = () => query()
  }
  for (const query of [os.homedir, os.hostname, os.uptime]) query.withoutStackTrace = query.bind(os)
  return { process, os }
}
