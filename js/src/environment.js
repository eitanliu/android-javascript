import EventEmitter from '@jspm/core/nodelibs/events'
import { Writable, Readable } from '@jspm/core/nodelibs/stream'
import { performance } from './diagnostics'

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

export function environment({ arch = 'unknown', release = '', parallelism = 1, heapBytes = 0 }, constants) {
  const uptime = () => performance.now() / 1000
  const process = Object.assign(new EventEmitter(), {
    env: Object.create(null),
    argv: ['android-javascript'],
    execArgv: [],
    arch, platform: 'android', title: 'android-javascript',
    // 仅表示隔离环境，不伪造 Node 版本、宿主进程 ID 或设备用户信息。
    pid: 0, version: '', versions: {},
    cwd: () => '/',
    nextTick(fn, ...args) {
      if (typeof fn !== 'function') throw new TypeError('Expected a function')
      queueMicrotask(() => fn(...args))
    },
    hrtime, uptime,
    memoryUsage: () => ({ heapTotal: heapBytes }),
    stdout: output(text => console.log(text)),
    stderr: output(text => console.error(text)),
    stdin: Readable.from([]),
    emitWarning(warning) {
      if (!this.emit('warning', warning)) console.warn(String(warning))
    },
  })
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
    networkInterfaces: () => ({}),
    cpus: () => [],
    loadavg: () => [0, 0, 0],
    totalmem: () => heapBytes,
    freemem: () => 0,
    uptime,
    constants: { signals: group('SIG'), errno: group('E') },
  }
  return { process, os }
}
