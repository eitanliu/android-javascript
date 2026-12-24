import EventEmitter from '@jspm/core/nodelibs/events'
import { Writable, Readable } from '@jspm/core/nodelibs/stream'
import { performance } from './diagnostics'
import { umask } from './file-metadata'
import { accessors, lazy } from './properties'
import { processConfiguration } from './signals'
import { queueCallback } from './bridge'
import { processOperations } from './platform-operations'

function output(write) {
  return new Writable({
    write(chunk, encoding, done) {
      write(chunk.toString())
      done()
    },
  })
}

function hrtime(since = [0, 0]) {
  const elapsed = Math.floor(performance.now() * 1e6) - since[0] * 1e9 - since[1]
  const seconds = Math.floor(elapsed / 1e9)
  return [seconds, elapsed - seconds * 1e9]
}
hrtime.bigint = () => BigInt(Math.floor(performance.now() * 1e6))

export function environment({
  arch = 'unknown', release = '', parallelism = 1, heapBytes = 0, priority = 0, sessionId = 1, tlsAlpn = false, tlsBoringSslVersion,
}, constants) {
  const uptime = () => performance.now() / 1000
  const process = Object.assign(processConfiguration(new EventEmitter()), {
    ...processOperations(),
    env: Object.create(null),
    argv: ['android-javascript'],
    argv0: 'android-javascript',
    execArgv: [],
    execPath: '/android-javascript',
    arch, platform: 'android', title: 'android-javascript',
    // 仅表示隔离环境，不伪造 Node 版本、宿主进程 ID 或设备用户信息。
    ppid: 0, version: '', versions: {}, exitCode: undefined,
    release: { name: 'android-javascript' },
    features: {
      inspector: false, debug: false, uv: false, ipv6: true,
      tls: true, tls_alpn: tlsAlpn, tls_sni: true, tls_ocsp: false, openssl_is_boringssl: tlsBoringSslVersion !== undefined,
      cached_builtins: false, require_module: true, quic: false, typescript: false,
    },
    constrainedMemory: () => heapBytes,
    ref(value) {
      const ref = value?.[Symbol.for('nodejs.ref')] ?? value?.ref
      if (typeof ref === 'function') ref.call(value)
    },
    unref(value) {
      const unref = value?.[Symbol.for('nodejs.unref')] ?? value?.unref
      if (typeof unref === 'function') unref.call(value)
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
    emitWarning(warning) {
      if (!this.emit('warning', warning)) console.warn(String(warning))
    },
  })
  Object.defineProperty(process, 'pid', { value: sessionId, enumerable: true })
  accessors(process.features, ['cached_builtins', 'require_module', 'quic', 'typescript'])
  lazy(process, 'stdout', () => output(text => console.log(text)))
  lazy(process, 'stderr', () => output(text => console.error(text)))
  lazy(process, 'stdin', () => Readable.from([]))
  const group = prefix => Object.fromEntries(Object.entries(constants).filter(([key]) => key.startsWith(prefix)))
  const os = {
    arch: () => arch,
    machine: () => arch,
    platform: () => process.platform,
    type: () => 'Linux',
    release: () => release,
    version: () => ('Android ' + release).trim(),
    endianness: () => new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 'LE' : 'BE',
    EOL: '\n', devNull: '/dev/null',
    homedir: () => '/',
    tmpdir: () => '/tmp',
    hostname: () => 'localhost',
    userInfo: () => ({ username: 'sandbox', homedir: '/', uid: -1, gid: -1, shell: null }),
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
    uptime,
    constants: {
      UV_UDP_REUSEADDR: constants.UV_UDP_REUSEADDR, dlopen: group('RTLD_'),
      signals: group('SIG'), errno: group('E'), priority: group('PRIORITY_'),
    },
  }
  for (const query of [os.homedir, os.hostname, os.uptime]) query.withoutStackTrace = query.bind(os)
  return { process, os }
}
