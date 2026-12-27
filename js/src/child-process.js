import { inspect } from 'node-inspect-extracted'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import EventEmitter from './events'
import { sessionBuiltin } from './bindings'
import { invalidArgumentType } from './platform-operations'
import { pathModules } from './paths'
import { alternateCall } from './host-sync'
import { ResourceReference } from './resources'
import { uncaught } from './session-process'
import { diagnostics } from './channels'
import { scriptIpc } from './script-ipc'

// 每份引导脚本只属于一个 isolate。未配置授权时沿用 Node --permission 的同步拒绝行为。
let port
let signals
let errno
let nativeSignals
const children = new Map()
const systemChildren = new Map()
const start = Symbol('start')
const stopProcess = Symbol('stop')

export function installChildProcesses(request, constants, native) {
  port = request
  signals = constants.signals
  errno = constants.errno
  nativeSignals = native
  alternateCall(spawnSync, capture)
  alternateCall(execFileSync, (file, args, options) => execute(file, args, options, false))
  alternateCall(execSync, (command, options) => execute(command, [], options, true))
  const kill = process.kill
  process.kill = (pid, signal) => {
    const id = Number(pid)
    const logical = children.get(id)
    const system = systemChildren.get(id)
    // 系统 PID 仅是宿主授权的临时别名。发生编号冲突时不能向另一个进程发送信号。
    if (system && ((logical && logical !== system) || id === process.pid)) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill', errno: -errno.ESRCH })
    }
    const child = logical ?? system
    return child ? child[stopProcess](signal, pid < 0) : kill(pid, signal)
  }
}

function deny(resource) {
  throw Object.assign(new Error('Access to this API has been restricted. Use --allow-child-process to manage permissions.'), {
    code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess', resource,
  })
}

function invalid(name, value, message = 'is invalid') {
  const type = name.includes('.') ? 'property' : 'argument'
  throw Object.assign(new TypeError("The " + type + " '" + name + "' " + message + '. Received ' + inspect(value)), {
    code: 'ERR_INVALID_ARG_VALUE',
  })
}

function validateName(name, value) {
  if (typeof value !== 'string') invalidArgumentType(name, 'of type string', value)
  if (value.includes('\0')) invalid(name, value, 'must be a string without null bytes')
}

function validateOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
}

function validateArguments(args, name) {
  for (let index = 0; index < args.length; index++) {
    const value = args[index]
    if (typeof value === 'string') validateName(name + '[' + index + ']', value)
  }
}

function parameters(args, options) {
  if (args != null && !Array.isArray(args)) {
    if (typeof args !== 'object') invalidArgumentType('args', 'of type object', args)
    options = args
  } else if (args) validateArguments(args, 'args')
  if (options !== undefined) validateOptions(options)
  return options ?? {}
}

function validateFile(file) {
  validateName('file', file)
  if (!file) invalid('file', file, 'cannot be empty')
}

function validateTimeout(timeout) {
  if (timeout != null && (!Number.isInteger(timeout) || timeout < 0)) {
    throw Object.assign(new RangeError('The value of "timeout" is out of range. It must be an unsigned integer. Received ' +
      inspect(timeout)), { code: 'ERR_OUT_OF_RANGE' })
  }
}

function checkSignal(signal) {
  const available = signals ?? sessionBuiltin('node:os').constants.signals
  const known = typeof signal === 'string'
    ? signal.toUpperCase().startsWith('SIG') && Object.hasOwn(available, signal.toUpperCase())
    : Object.keys(available).some(key => key.startsWith('SIG') && available[key] === signal)
  if (!known) {
    throw Object.assign(new TypeError('Unknown signal: ' + (typeof signal === 'string' ? signal : inspect(signal))), {
      code: 'ERR_UNKNOWN_SIGNAL',
    })
  }
}

function validateKillSignal(signal) {
  if (signal == null) return
  if (typeof signal !== 'string' && typeof signal !== 'number') {
    invalidArgumentType('options.killSignal', 'one of type string or number', signal)
  }
  checkSignal(signal)
}

function validateMaxBuffer(value) {
  if (value != null && !(typeof value === 'number' && value >= 0)) {
    const message = 'The value of "options.maxBuffer" is out of range. It must be a positive number. Received '
    throw Object.assign(new RangeError(message + inspect(value)), { code: 'ERR_OUT_OF_RANGE' })
  }
}

function validate(options, shellCommand = false) {
  const { cwd, signal, timeout, stdio } = options
  if (cwd != null && typeof cwd !== 'string' && !Buffer.isBuffer(cwd) && !(cwd instanceof URL)) {
    invalidArgumentType('options.cwd', 'of type string or an instance of Buffer or URL', cwd)
  }
  if (cwd instanceof URL) pathModules.url.fileURLToPath(cwd)
  if (typeof cwd === 'string' ? cwd.includes('\0') : Buffer.isBuffer(cwd) && cwd.includes(0)) {
    invalid('options.cwd', cwd, 'must be a string, Uint8Array, or URL without null bytes')
  }
  if (options.detached != null && typeof options.detached !== 'boolean') {
    invalidArgumentType('options.detached', 'of type boolean', options.detached)
  }
  for (const key of ['uid', 'gid']) {
    const value = options[key]
    if (value != null && (!Number.isInteger(value) || (value | 0) !== value)) {
      invalidArgumentType('options.' + key, 'int32', value)
    }
  }
  const shell = shellCommand && typeof options.shell !== 'string' ? true : options.shell
  if (shell != null && typeof shell !== 'string' && typeof shell !== 'boolean') {
    invalidArgumentType('options.shell', 'one of type boolean or string', shell)
  }
  if (options.argv0 != null) validateName('options.argv0', options.argv0)
  for (const key of ['windowsHide', 'windowsVerbatimArguments']) {
    const value = options[key]
    if (value != null && typeof value !== 'boolean') invalidArgumentType('options.' + key, 'of type boolean', value)
  }
  if (typeof shell === 'string') validateName('options.shell', shell)
  if (options.env != null) {
    for (const key in options.env) {
      const value = options.env[key]
      if (value === undefined) continue
      const name = "options.env['" + key + "']"
      validateName(name, key)
      if (typeof value === 'string') validateName(name, value)
    }
  }
  validateTimeout(timeout)
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  validateKillSignal(options.killSignal)
  if (typeof stdio === 'string' && !['ignore', 'pipe', 'overlapped', 'inherit'].includes(stdio)) invalid('stdio', stdio)
  if (Array.isArray(stdio) && stdio.filter(value => value === 'ipc').length > 1) {
    throw Object.assign(new Error('Child process can have only one IPC pipe'), { code: 'ERR_IPC_ONE_PIPE' })
  }
  if (options.serialization !== undefined && !['json', 'advanced'].includes(options.serialization)) {
    invalid('options.serialization', options.serialization, "must be one of: undefined, 'json', 'advanced'")
  }
  return shell === true ? '/system/bin/sh' : shell
}

function spawn(file, args, options) {
  validateFile(file)
  const config = parameters(args, options)
  const shell = validate(config)
  if (!port) deny(shell || file)
  const argv = Array.isArray(args) ? args.map(String) : []
  const child = new ChildProcess()
  child[start](shell || file, shell ? ['-c', [file, ...argv].join(' ')] : argv, config)
  return child
}

function syncTarget(file, args, options, shell = false) {
  validateFile(file)
  const config = parameters(args, options)
  const executable = validate(config, shell)
  validateMaxBuffer(config.maxBuffer)
  return executable || file
}

function spawnSync(file, args, options) {
  unsupported('spawnSync', syncTarget(file, args, options))
}

function unsupported(name, file) {
  if (!port) deny(file)
  throw Object.assign(new Error(name + ' requires a supported script call site'), {
    code: 'ERR_SYNC_CALL_UNSUPPORTED', syscall: name,
  })
}

// 静态转换的调用等到进程和两条管道都结束才交付结果。宿主仍对每次启动单独授权。
async function capture(file, args, options) {
  validateFile(file)
  const config = parameters(args, options)
  validate(config)
  validateMaxBuffer(config.maxBuffer)
  const { encoding, timeout, killSignal, maxBuffer = 1024 * 1024 } = config
  let input = config.input
  if (typeof input === 'string') input = Buffer.from(input, encoding)
  else if (ArrayBuffer.isView(input)) input = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  else if (input != null) {
    invalidArgumentType('options.stdio[0]', 'of type string or an instance of Buffer, TypedArray, or DataView', input)
  }
  const child = spawn(file, Array.isArray(args) ? args : [], { ...config, timeout: 0 })
  let started = false
  let failure
  let timer
  let size = 0
  const stop = code => {
    if (failure) return
    failure = code
    child.kill(killSignal)
  }
  const collect = stream => {
    if (!stream) return () => null
    const chunks = []
    stream.on('data', chunk => {
      if (failure) return
      chunks.push(chunk)
      size += chunk.length
      if (maxBuffer && size > maxBuffer) stop('ENOBUFS')
    })
    return () => {
      const value = Buffer.concat(chunks)
      return encoding && encoding !== 'buffer' ? value.toString(encoding) : value
    }
  }
  const stdout = collect(child.stdout)
  const stderr = collect(child.stderr)
  child.on('error', error => { failure ??= error.code })
  child.stdin?.on('error', error => { failure ??= error.code })
  child.once('spawn', () => {
    started = true
    if (timeout) timer = setTimeout(stop, timeout, 'ETIMEDOUT')
    child.stdin?.end(input)
  })
  await new Promise(resolve => child.once('close', resolve))
  if (timer) clearTimeout(timer)
  const output = started ? [null, stdout(), stderr()] : null
  const result = {
    status: started ? child.exitCode : null, signal: child.signalCode,
    output, pid: started ? child.pid : 0, stdout: output?.[1], stderr: output?.[2],
  }
  if (failure) {
    const syscall = 'spawnSync ' + child.spawnfile
    result.error = Object.assign(new Error(syscall + ' ' + failure), {
      errno: -(errno[failure] ?? errno.EIO), code: failure, syscall, path: child.spawnfile, spawnargs: child.spawnargs.slice(1),
    })
  }
  return result
}

async function execute(file, args, options, shell) {
  if (shell) validateName('command', file)
  const config = parameters(args, options)
  const command = Array.isArray(args) ? args : []
  const result = await capture(file, command, shell
    ? { ...config, shell: typeof config.shell === 'string' ? config.shell : true }
    : config)
  if (!config.stdio && result.stderr) process.stderr.write(result.stderr)
  if (result.error) throw Object.assign(result.error, result)
  if (result.status !== 0) {
    const label = shell ? file : [config.argv0 || file, ...command].join(' ')
    const error = result.stderr?.length ? '\n' + result.stderr : ''
    throw Object.assign(new Error('Command failed: ' + label + error), result)
  }
  return result.stdout
}

function execFile(file, args, options, callback) {
  if (typeof args === 'function') {
    callback = args
    args = undefined
    options = undefined
  } else if (args != null && typeof args === 'object' && !Array.isArray(args)) {
    callback = options
    options = args
    args = undefined
  }
  if (typeof options === 'function') {
    callback = options
    options = undefined
  } else if (options != null) validateOptions(options)
  if (callback != null && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
  const config = options ?? {}
  if (config.argv0 != null) validateName('options.argv0', config.argv0)
  validateTimeout(config.timeout)
  validateMaxBuffer(config.maxBuffer)
  validateKillSignal(config.killSignal)
  const child = spawn(file, args ?? [], { ...config, stdio: 'pipe' })
  const { maxBuffer = 1024 * 1024, encoding = 'utf8' } = config
  let error
  const capture = name => {
    const chunks = []
    let size = 0
    child[name].on('data', bytes => {
      if (error) return
      chunks.push(bytes.subarray(0, maxBuffer - size))
      size += bytes.length
      if (size > maxBuffer) {
        error = Object.assign(new RangeError(name + ' maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
        child.kill(config.killSignal)
      }
    })
    return () => {
      const value = Buffer.concat(chunks)
      return encoding && encoding !== 'buffer' ? value.toString(encoding) : value
    }
  }
  const stdout = capture('stdout')
  const stderr = capture('stderr')
  child.on('error', failure => { error ??= failure })
  child.once('close', (code, signal) => {
    const out = stdout()
    const err = stderr()
    const cmd = [file, ...(Array.isArray(args) ? args : [])].join(' ')
    if (!error && (code !== 0 || signal)) {
      error = Object.assign(new Error('Command failed: ' + cmd + '\n' + err), { code, signal, killed: child.killed })
    }
    if (error) error.cmd = cmd
    callback?.(error ?? null, out, err)
  })
  return child
}

function execFileSync(file, args, options) {
  unsupported('execFileSync', syncTarget(file, args, options))
}

function exec(command, options, callback) {
  validateName('command', command)
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  if (callback != null && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
  const config = options ?? {}
  return execFile(command, [], { ...config, shell: typeof config.shell === 'string' ? config.shell : true }, callback)
}

function execSync(command, options) {
  validateName('command', command)
  unsupported('execSync', syncTarget(command, null, options, true))
}

// 原生自定义 promisify 包装在构造返回的 Promise 之前创建子进程，权限错误仍同步抛出。
for (const method of [exec, execFile]) {
  Object.defineProperty(method, Symbol.for('nodejs.util.promisify.custom'), {
    value: (...args) => {
      const { promise, resolve, reject } = Promise.withResolvers()
      promise.child = method(...args, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }))
        else resolve({ stdout, stderr })
      })
      return promise
    },
  })
}

function fork(modulePath, args = [], options) {
  return forkScript(modulePath, args, options)
}

export function forkScript(modulePath, args, options, clusterId, enabled = true) {
  if (modulePath instanceof URL) modulePath = pathModules.url.fileURLToPath(modulePath)
  if (Buffer.isBuffer(modulePath)) modulePath = modulePath.toString()
  if (typeof modulePath !== 'string') {
    invalidArgumentType('modulePath', 'of type string or an instance of Buffer or URL', modulePath)
  }
  if (modulePath.includes('\0')) invalid('modulePath', modulePath, 'must be a string, Uint8Array, or URL without null bytes')
  if (args != null && typeof args !== 'object') invalidArgumentType('args', 'an instance of Array', args)
  const settings = (args != null && !Array.isArray(args) ? args : options) ?? {}
  validateOptions(settings)
  const file = settings.execPath || process.execPath
  if (typeof file === 'string') validateName('options.execPath', file)
  const execArgv = settings.execArgv || process.execArgv
  validateArguments(execArgv, 'options.execArgv')
  if (Array.isArray(settings.stdio) && !settings.stdio.includes('ipc')) {
    throw Object.assign(new Error("Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"), {
      code: 'ERR_CHILD_PROCESS_IPC_REQUIRED',
    })
  }
  const argv = [...execArgv, modulePath, ...(Array.isArray(args) ? args : [])].map(String)
  validateFile(file)
  validateArguments(argv, 'args')
  validate({ ...settings, shell: false })
  const { serialization = 'json' } = settings
  const stdio = settings.stdio ?? (settings.silent ? 'pipe' : 'inherit')
  if (Array.isArray(stdio)) {
    if (stdio[3] !== 'ipc' || stdio.length !== 4) invalid('stdio', stdio)
  }
  // 自定义可执行文件不能退回系统命令授权。宿主仍需逐条核准 ScriptCommand 和 IPC。
  if (!enabled || !port || file !== process.execPath) deny(file)
  const child = new ChildProcess()
  child[start](file, argv, { ...settings, stdio }, { serialization, clusterId })
  return child
}

// 子进程及其标准管道各自占用一个事件循环引用。unref 不关闭管道，重新 ref 后仍能读写。
function pipeReference(stream) {
  const reference = new ResourceReference('PipeWrap')
  reference.start()
  stream.once('close', () => reference.stop())
  Object.defineProperties(stream, {
    ref: { configurable: true, writable: true, value: function ref() {
      reference.ref()
      return this
    } },
    unref: { configurable: true, writable: true, value: function unref() {
      reference.unref()
      return this
    } },
  })
  return stream
}

function inputStream(call) {
  return pipeReference(new Writable({
    write(chunk, encoding, done) {
      call('stdin', chunk.toString('base64')).then(() => done(), done)
    },
    final(done) {
      call('stdin', null).then(() => done(), done)
    },
  }))
}

// 标准流恢复后要在下一轮定时器之前读出已缓冲的数据。浏览器流的默认 nextTick 使用定时器，
// 那会让等待退出的调用方在 drain 恢复读取和实际交付数据之间提前结束文件写入。
class ChildOutput extends Readable {
  #scheduled = false
  resume() {
    if (this.readableFlowing || this.listenerCount('readable')) return super.resume()
    this.readableFlowing = true
    super.resume()
    if (this.#scheduled) return this
    this.#scheduled = true
    process.nextTick(() => {
      this.#scheduled = false
      if (this.destroyed) return
      this.read(0)
      this.emit('resume')
      while (this.readableFlowing && !this.destroyed && this.read() !== null) {
        // 监听器再次 pause 时立刻停止。
      }
    })
    return this
  }
}

function outputStream(child, call, channel) {
  // 每次 _read 只取一块。消费方暂停时让系统管道施加背压。
  return pipeReference(new ChildOutput({
    read() {
      call(channel).then(data => {
        if (this.destroyed) return
        this.push(data === null ? null : Buffer.from(data, 'base64'))
      }, error => {
        // 终止时系统可能先关闭进程管道，再通知 wait。仍要让流读者收到结束事件。
        if (child.killed) this.push(null)
        else this.destroy(error)
      })
    },
  }))
}

function finished(stream) {
  if (!stream) return
  return new Promise(resolve => {
    stream.once('end', resolve)
    stream.once('close', resolve)
    stream.once('error', resolve)
  })
}

function signalName(signal) {
  if (signal === 0) return 0
  const name = typeof signal === 'string' ? signal.toUpperCase() : Object.keys(signals ?? {}).find(key => signals[key] === signal)
  if (name && Object.hasOwn(signals ?? {}, name) && (nativeSignals || name === 'SIGTERM' || name === 'SIGKILL')) return name
  throw Object.assign(new TypeError('Unsupported child signal: ' + signal), { code: 'ERR_UNKNOWN_SIGNAL' })
}

class ChildProcess extends EventEmitter {
  #call
  #stopping
  #reference = new ResourceReference('ProcessWrap')
  connected = false
  signalCode = null
  exitCode = null
  killed = false
  spawnfile = null
  constructor() {
    super()
    diagnostics.channel('child_process').publish({ process: this })
  }
  spawn(options) {
    if (!options || typeof options !== 'object') invalidArgumentType('options', 'of type object', options)
    validateName('options.file', options.file)
    if (options.args != null && !Array.isArray(options.args)) invalidArgumentType('options.args', 'an instance of Array', options.args)
    if (!port) deny(options.file)
    this[start](options.file, options.args?.slice(1) ?? [], options)
    return 0
  }
  [start](file, args, options, ipc) {
    const { stdio, signal, timeout, detached = false } = options
    if (!ipc && Array.isArray(stdio) && stdio.includes('ipc')) deny(file)
    const inherit = new Set()
    const streams = [0, 1, 2].map(i => {
      const mode = (Array.isArray(stdio) ? stdio[i] : stdio) ?? 'pipe'
      if (ipc && mode === 'inherit') {
        inherit.add(i)
        return i === 0 ? 'ignore' : 'pipe'
      }
      if (mode === 'overlapped') return 'pipe'
      if (!['ignore', 'pipe'].includes(mode)) invalid('stdio', mode)
      return mode
    })
    if (options.killSignal != null) signalName(options.killSignal)
    const target = options.cwd
    const cwd = target instanceof URL ? pathModules.url.fileURLToPath(target) : String(target ?? process.cwd())
    // 授权器仍收到原始 cwd。相对目录的基准单独传递，不预先折叠 .. 或改动用户环境。
    const parentCwd = cwd && !cwd.startsWith('/') ? process.cwd() : undefined
    const env = Object.create(null)
    for (const [key, value] of Object.entries(options.env ?? process.env)) {
      if (value === undefined) continue
      validateName('options.env', key)
      env[key] = String(value)
      validateName('options.env', env[key])
    }
    if (ipc) streams.push('ipc')
    const command = { file, args: [...args], cwd, parentCwd, env, detached, stdio: streams, ...ipc }
    let launch
    const begin = () => {
      launch = port('child', ['start', command])
      return launch.promise
    }
    const started = port.flushMemory ? port.flushMemory().then(begin) : begin()
    const call = this.#call = async (operation, ...params) => {
      await started
      const task = port('child', [operation, launch.id, ...params])
      // 等待退出和阻塞读取由进程与管道本身保活，端口调用不再额外持有引用。
      if (['ipcReceive', 'wait', 'stdout', 'stderr'].includes(operation)) task.unref()
      return task.promise
    }
    this.spawnfile = file
    this.spawnargs = [options.argv0 ?? file, ...args]
    // 使用逻辑 PID，脚本只能向当前会话持有的直接子进程发送信号。
    const pid = this.pid = process.pid + (launch?.id ?? port.reserveId())
    children.set(pid, this)
    if (detached) children.set(-pid, this)
    this.#reference.start()
    this.stdin = streams[0] === 'pipe' ? inputStream(call) : null
    this.stdout = streams[1] === 'pipe' ? outputStream(this, call, 'stdout') : null
    this.stderr = streams[2] === 'pipe' ? outputStream(this, call, 'stderr') : null
    const outputs = [this.stdout, this.stderr]
    const pipes = Promise.all(outputs.map(finished))
    if (inherit.has(1)) {
      this.stdout.pipe(process.stdout, { end: false })
      this.stdout = null
    }
    if (inherit.has(2)) {
      this.stderr.pipe(process.stderr, { end: false })
      this.stderr = null
    }
    this.stdio = [this.stdin, this.stdout, this.stderr]
    const channel = ipc && scriptIpc(this, {
      serialization: ipc.serialization,
      send: frame => call('ipcSend', frame),
      receive: () => call('ipcReceive'),
    })
    if (ipc) this.stdio.push(null)
    const stop = () => this.kill(options.killSignal)
    const abort = () => {
      if (stop()) this.emit('error', Object.assign(new Error('The operation was aborted'), {
        code: 'ABORT_ERR', name: 'AbortError', cause: signal.reason,
      }))
    }
    const timer = timeout ? setTimeout(stop, timeout) : undefined
    if (signal?.aborted) queueMicrotask(abort)
    else signal?.addEventListener('abort', abort, { once: true })
    const complete = async () => {
      let alias
      try {
        alias = await started
        if (alias > 0) systemChildren.set(alias, this)
        this.emit('spawn')
        // 子会话退出可能先于最后一个回包。必须等断开标记前的消息全部交付，才能发布退出并回收通道。
        const [status] = await Promise.all([call('wait'), channel?.pump()])
        if (systemChildren.get(alias) === this) systemChildren.delete(alias)
        if (status < 0) this.signalCode = signalName(-status)
        else if (!nativeSignals && this.#stopping && (status === 137 || status === 143)) this.signalCode = signalName(status - 128)
        else this.exitCode = status
        this.emit('exit', this.exitCode, this.signalCode)
        for (const stream of outputs) {
          if (stream && stream.readableFlowing == null) stream.resume()
        }
        await pipes
      } catch (error) {
        channel?.abandon()
        for (const stream of outputs) stream?.destroy()
        const code = error.code || error.message
        this.exitCode = -({ EACCES: 13, ENOENT: 2, ENOTDIR: 20 }[code] ?? 5)
        this.emit('error', Object.assign(error, {
          code, errno: this.exitCode, path: file, syscall: 'spawn ' + file, spawnargs: args,
        }))
      } finally {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        children.delete(pid)
        children.delete(-pid)
        if (systemChildren.get(alias) === this) systemChildren.delete(alias)
        this.stdin?.destroy()
        this.#call = undefined
        if (launch) await port('child', ['release', launch.id]).promise
        this.#reference.stop()
        this.emit('close', this.exitCode, this.signalCode)
      }
    }
    complete().catch(uncaught)
  }
  kill(signal) {
    // 即使没有活动进程，Node 仍会先检查信号名称。校验不会发出系统信号。
    if (signal !== undefined && signal !== 0) checkSignal(signal)
    return this[stopProcess](signal, false)
  }
  [stopProcess](signal = 'SIGTERM', group) {
    if (!this.#call) return false
    const name = signalName(signal)
    const exited = this.exitCode !== null || this.signalCode !== null
    if (exited && !(group && nativeSignals)) return false
    if (name === 0) return true
    if (!exited) {
      this.#stopping = name
      this.killed = true
    }
    this.#call('stop', signals[name], group).catch(error => this.emit('error', error))
    return true
  }
  ref() { this.#reference.ref() }
  unref() { this.#reference.unref() }
  [Symbol.dispose]() {
    if (!this.killed) this.kill()
  }
}

for (const name of ['spawn', 'kill', 'ref', 'unref', Symbol.dispose]) {
  Object.defineProperty(ChildProcess.prototype, name, { enumerable: true })
}

export const childProcess = { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawn, spawnSync }
