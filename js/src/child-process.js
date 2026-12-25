import { inspect } from 'node-inspect-extracted'
import EventEmitter from './events'
import { invalidArgumentType } from './platform-operations'
import { pathModules } from './paths'

// 系统沙箱没有启动宿主子进程的授权。与 Node --permission 一样，先校验调用参数，再同步拒绝创建。
function deny(resource) {
  throw Object.assign(new Error('Access to this API has been restricted. Use --allow-child-process to manage permissions.'), {
    code: 'ERR_ACCESS_DENIED', permission: 'ChildProcess', resource,
  })
}

function invalid(name, value, message = 'is invalid') {
  throw Object.assign(new TypeError("The argument '" + name + "' " + message + '. Received ' + inspect(value)), {
    code: 'ERR_INVALID_ARG_VALUE',
  })
}

function validateName(name, value) {
  if (typeof value !== 'string') invalidArgumentType(name, 'of type string', value)
  if (value.includes('\0')) invalid(name, value, 'must be a string without null bytes')
}

function parameters(args, options) {
  if (args != null && !Array.isArray(args)) {
    if (typeof args !== 'object') invalidArgumentType('args', 'of type object', args)
    options = args
  } else if (args) {
    for (const [index, arg] of args.entries()) {
      if (typeof arg === 'string') validateName('args[' + index + ']', arg)
    }
  }
  if (options != null && typeof options !== 'object') invalidArgumentType('options', 'of type object', options)
  return options ?? {}
}

function launch(file, options, shellCommand = false) {
  validateName('file', file)
  if (!file) invalid('file', file, 'cannot be empty')
  const { cwd, signal, timeout, maxBuffer, stdio } = options
  if (cwd != null && typeof cwd !== 'string' && !Buffer.isBuffer(cwd) && !(cwd instanceof URL)) {
    invalidArgumentType('options.cwd', 'of type string or an instance of Buffer or URL', cwd)
  }
  if (cwd instanceof URL) pathModules.url.fileURLToPath(cwd)
  if (typeof cwd === 'string') validateName('options.cwd', cwd)
  for (const key of ['detached', 'windowsHide', 'windowsVerbatimArguments']) {
    const value = options[key]
    if (value != null && typeof value !== 'boolean') invalidArgumentType('options.' + key, 'of type boolean', value)
  }
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (timeout != null && (!Number.isInteger(timeout) || timeout < 0 || timeout > 0xffffffff)) {
    throw Object.assign(new RangeError('The value of "timeout" is out of range. It must be an unsigned integer. Received ' +
      inspect(timeout)), { code: 'ERR_OUT_OF_RANGE' })
  }
  if (maxBuffer != null && !(typeof maxBuffer === 'number' && maxBuffer >= 0)) {
    throw Object.assign(new RangeError('Invalid options.maxBuffer'), { code: 'ERR_OUT_OF_RANGE' })
  }
  if (typeof stdio === 'string' && !['ignore', 'pipe', 'overlapped', 'inherit'].includes(stdio)) invalid('stdio', stdio)
  const shell = shellCommand && typeof options.shell !== 'string' ? true : options.shell
  if (typeof shell === 'string') validateName('options.shell', shell)
  else if (shell != null && typeof shell !== 'boolean') invalidArgumentType('options.shell', 'one of type boolean or string', shell)
  deny(shell === true ? '/system/bin/sh' : shell || file)
}

function spawn(file, args, options) {
  launch(file, parameters(args, options))
}

function spawnSync(file, args, options) {
  launch(file, parameters(args, options))
}

function execFile(file, args, options, callback) {
  if (typeof args === 'function') {
    callback = args
    args = undefined
  } else if (typeof options === 'function' || (args && !Array.isArray(args))) {
    callback = options
    options = undefined
  }
  if (callback != null && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
  spawn(file, args, options)
}

function execFileSync(file, args, options) {
  spawnSync(file, args, options)
}

function exec(command, options, callback) {
  validateName('command', command)
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  if (callback != null && typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
  launch(command, parameters(null, options), true)
}

function execSync(command, options) {
  validateName('command', command)
  launch(command, parameters(null, options), true)
}

// 原生自定义 promisify 包装在构造返回的 Promise 之前创建子进程，权限错误仍同步抛出。
for (const method of [exec, execFile]) {
  Object.defineProperty(method, Symbol.for('nodejs.util.promisify.custom'), {
    configurable: true, value: (...args) => method(...args),
  })
}

function fork(modulePath, args = [], options) {
  if (modulePath instanceof URL) modulePath = pathModules.url.fileURLToPath(modulePath)
  validateName('modulePath', modulePath)
  const settings = parameters(args, options)
  if (Array.isArray(settings.stdio) && !settings.stdio.includes('ipc')) {
    throw Object.assign(new Error("Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"), {
      code: 'ERR_CHILD_PROCESS_IPC_REQUIRED',
    })
  }
  launch(settings.execPath || process.execPath, { ...settings, shell: false })
}

class ChildProcess extends EventEmitter {
  connected = false
  signalCode = null
  exitCode = null
  killed = false
  spawnfile = null
  spawn(options) {
    if (!options || typeof options !== 'object') invalidArgumentType('options', 'of type object', options)
    validateName('options.file', options.file)
    if (options.args != null && !Array.isArray(options.args)) invalidArgumentType('options.args', 'an instance of Array', options.args)
    this.spawnfile = options.file
    this.spawnargs = options.args
    deny(options.file)
  }
  // 未获得进程句柄时不会发送信号，也没有可保活的资源。
  kill() { return false }
  ref() {}
  unref() {}
  [Symbol.dispose]() { this.kill() }
}

export const childProcess = { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawn, spawnSync }
