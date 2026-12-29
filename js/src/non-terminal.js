import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { inspect } from 'node-inspect-extracted'
import util from '@jspm/core/nodelibs/util'

// APK 内的文件不属于 Node 的单文件可执行应用，资源访问遵守普通 Node 进程的校验顺序。
function noExecutable() {
  throw Object.assign(new Error('Operation cannot be invoked when not in a single-executable application'), {
    code: 'ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION',
  })
}

function rawAsset(key) {
  if (typeof key !== 'string') invalidArgumentType('key', 'of type string', key)
  noExecutable()
}

export const sea = {
  isSea() { return false },
  getAsset(key, encoding) {
    if (encoding !== undefined && typeof encoding !== 'string') invalidArgumentType('encoding', 'of type string', encoding)
    rawAsset(key)
  },
  getRawAsset(key) { rawAsset(key) },
  getAssetAsBlob(key, options) { rawAsset(key) },
  getAssetKeys() { noExecutable() },
}

let warned = false
export function getColorDepth(env = process.env) {
  const disabled = ['NODE_DISABLE_COLORS', 'NO_COLOR'].filter(key => env[key] !== undefined && env[key] !== '')
  if (env.FORCE_COLOR !== undefined) {
    const level = new Map([['', 4], ['1', 4], ['true', 4], ['2', 8], ['3', 24]]).get(env.FORCE_COLOR)
    if (level && disabled.length && !warned) {
      warned = true
      process.emitWarning("The '" + disabled.join("' and '") + "' env is ignored due to the 'FORCE_COLOR' env being set.")
    }
    return level ?? 1
  }
  if (disabled.length || env.TERM === 'dumb') return 1
  if (env.TMUX) return 24
  if (Object.hasOwn(env, 'TF_BUILD') && Object.hasOwn(env, 'AGENT_NAME')) return 4
  if (Object.hasOwn(env, 'CI')) {
    for (const key of ['APPVEYOR', 'BUILDKITE', 'CIRCLECI', 'DRONE', 'GITEA_ACTIONS', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TRAVIS']) {
      if (Object.hasOwn(env, key)) return ['CIRCLECI', 'GITEA_ACTIONS', 'GITHUB_ACTIONS'].includes(key) ? 24 : 8
    }
    return env.CI_NAME === 'codeship' ? 8 : 1
  }
  if ('TEAMCITY_VERSION' in env) return /^(?:9\.0*[1-9]\d*\.|\d{2,}\.)/.test(env.TEAMCITY_VERSION) ? 4 : 1
  if (env.TERM_PROGRAM === 'iTerm.app') return !env.TERM_PROGRAM_VERSION || /^[0-2]\./.test(env.TERM_PROGRAM_VERSION) ? 8 : 24
  if (['MacTerm', 'HyperTerm'].includes(env.TERM_PROGRAM)) return 24
  if (env.TERM_PROGRAM === 'Apple_Terminal') return 8
  if (['truecolor', '24bit'].includes(env.COLORTERM) || /truecolor/.test(env.TERM)) return 24
  if (/^xterm-256/.test(env.TERM)) return 8
  const term = (env.TERM || '').toLowerCase()
  if (/^(?:mosh|rxvt-unicode-24bit|terminator|xterm-kitty)$/.test(term)) return 24
  if (/ansi|color|linux|direct|^(?:rxvt|screen|xterm|vt100|vt220|con\d*x\d)/.test(term)) return 4
  return env.COLORTERM || /^(?:eterm|cons25|console|cygwin|dtterm|gnome|hurd|jfbterm|konsole|kterm|mlterm|putty|st)$/.test(term) ? 4 : 1
}

function hasColors(count, env) {
  if (env === undefined && (count === undefined || typeof count === 'object' && count !== null)) {
    env = count
    count = 16
  }
  if (typeof count !== 'number') invalidArgumentType('count', 'of type number', count)
  if (!Number.isSafeInteger(count) || count < 2) {
    const expected = Number.isInteger(count) ? '>= 2 && <= 9007199254740991' : 'an integer'
    throw Object.assign(new RangeError('The value of "count" is out of range. It must be ' + expected + '. Received ' + count), {
      code: 'ERR_OUT_OF_RANGE',
    })
  }
  return count <= 2 ** getColorDepth(env)
}

function unavailable(fd) {
  if ((fd | 0) !== fd || fd < 0) {
    throw Object.assign(new RangeError('"fd" must be a positive integer: ' + (typeof fd === 'string' ? fd : inspect(fd))), {
      code: 'ERR_INVALID_FD',
    })
  }
  const info = { errno: -22, code: 'EINVAL', message: 'invalid argument', syscall: 'uv_tty_init' }
  throw Object.assign(new Error('TTY initialization failed: uv_tty_init returned EINVAL (invalid argument)'), {
    name: 'SystemError', code: 'ERR_TTY_INIT_FAILED', info, errno: info.errno, syscall: info.syscall,
  })
}

// 逻辑编号只在 node:tty 中有效。两端都属于同一个会话，不访问宿主描述符或标准流。
export const terminalStats = new WeakMap()

export function createTty(Socket, readline, request, terminal, cancelled) {
  const endpoints = new WeakMap()
  let configured = Promise.resolve()
  function isatty(fd) {
    return !!terminal && (fd === 65536 || fd === 65537)
  }
  function open(Type, fd, options) {
    if (!isatty(fd)) unavailable(fd)
    const stream = Reflect.construct(Socket, [{
      readableHighWaterMark: 0, ...options, handle: undefined,
    }], Type)
    endpoints.set(stream, { side: fd - 65536 })
    terminalStats.set(stream, { read: 0, written: 0, writing: 0 })
    return stream
  }
  function ReadStream(fd, options) {
    const stream = open(new.target ?? ReadStream, fd, options)
    stream.isTTY = true
    stream.isRaw = false
    stream.rawMode = false
    return stream
  }
  function WriteStream(fd) {
    const stream = open(new.target ?? WriteStream, fd)
    stream.columns = terminal.columns
    stream.rows = terminal.rows
    return stream
  }
  function read() {
    const endpoint = endpoints.get(this)
    if (!endpoint || endpoint.pending || this.destroyed) return
    const task = request('terminal', ['read', endpoint.side])
    endpoint.pending = task
    task.promise.then(data => {
      endpoint.pending = undefined
      if (this.destroyed) return
      const bytes = data == null ? null : Buffer.from(data, 'base64')
      if (bytes) terminalStats.get(this).read += bytes.length
      this.push(bytes)
    }, error => this.destroy(error))
  }
  function write(chunk, encoding, done) {
    const endpoint = endpoints.get(this)
    const stats = terminalStats.get(this)
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk)
    stats.writing = bytes.length
    let task
    function finish(error) {
      if (endpoint.writing !== cancel) return
      endpoint.writing = undefined
      stats.writing = 0
      if (!error) stats.written += bytes.length
      done(error)
    }
    // 桥取消只丢弃迟到的答复。显式结算当前写入，Writable 才能释放其余排队的回调和字节。
    function cancel() {
      endpoint.writing = undefined
      stats.writing = 0
      task?.cancel()
      const failure = Object.assign(new Error('write ECANCELED'), { code: 'ECANCELED', syscall: 'write' })
      if (cancelled !== undefined) failure.errno = -cancelled
      process.nextTick(done, failure)
    }
    endpoint.writing = cancel
    configured.then(() => {
      if (endpoint.writing !== cancel) return
      task = request('terminal', ['write', endpoint.side, bytes.toString('base64')])
      return task.promise
    }).then(() => finish(), finish)
  }
  function destroy(error, done) {
    const endpoint = endpoints.get(this)
    endpoint?.pending?.cancel()
    endpoint?.writing?.()
    endpoints.delete(this)
    Socket.prototype._destroy.call(this, error, done)
  }
  for (const type of [ReadStream, WriteStream]) {
    Object.setPrototypeOf(type, Socket)
    Object.setPrototypeOf(type.prototype, Socket.prototype)
    Object.assign(type.prototype, { _read: read, _write: write, _destroy: destroy })
  }
  constructorNames({ ReadStream, WriteStream })
  // 借用原型方法的非终端对象只更新模式。只有调用方已提供句柄时才转发模式变更。
  ReadStream.prototype.setRawMode = function (mode) {
    if (typeof mode === 'string' && mode !== 'io' && mode !== 'raw') {
      throw Object.assign(new TypeError("The argument 'mode' must be true, false, 'raw', or 'io'. Received " +
        inspect(mode)), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    const raw = mode === 'io' ? 'io' : mode ? 'raw' : false
    const value = raw === 'io' ? 2 : raw ? 3 : 0
    if (endpoints.has(this)) {
      // 端口只有异步回包。后续写入必须等真实终端设置完成，失败通过流的 error 事件报告。
      configured = configured.then(() => request('terminal', ['mode', value]).promise)
        .catch(error => this.destroy(error))
    }
    const errno = endpoints.has(this) ? 0 : this._handle?.setRawMode(value)
    if (errno) {
      const code = util.getSystemErrorName(errno)
      this.emit('error', Object.assign(new Error('setRawMode ' + code), { errno, code, syscall: 'setRawMode' }))
      return this
    }
    this.isRaw = raw !== false
    this.rawMode = raw
    return this
  }
  Object.assign(WriteStream.prototype, {
    isTTY: true, getColorDepth, hasColors,
    getWindowSize() { return [this.columns, this.rows] },
    cursorTo(x, y, callback) { return readline.cursorTo(this, x, y, callback) },
    moveCursor(x, y, callback) { return readline.moveCursor(this, x, y, callback) },
    clearLine(direction, callback) { return readline.clearLine(this, direction, callback) },
    clearScreenDown(callback) { return readline.clearScreenDown(this, callback) },
  })
  return { isatty, ReadStream, WriteStream }
}
