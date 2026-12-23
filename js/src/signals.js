// 会话没有向 Android 进程发送信号的权限。只允许操作自身的逻辑 PID。
let traceInterrupt = false
export function setTraceSigInt(enable) {
  traceInterrupt = !!enable
}

function signalError(code, description, Type = Error) {
  return Object.assign(new Type(description), { code })
}

// Node 用可写的数字属性表示调试端口，又在赋值时进行范围校验。
export function processConfiguration(emitter) {
  return new Proxy(emitter, {
    set(target, name, value, receiver) {
      if (name === 'debugPort') {
        value |= 0
        if (value !== 0 && (value < 1024 || value > 65535)) {
          throw signalError('ERR_OUT_OF_RANGE', 'Debug port must be 0 or in 1024..65535', RangeError)
        }
      }
      return Reflect.set(target, name, value, receiver)
    },
  })
}

export function installSignals(process, os, stop) {
  const pid = process.pid
  const signals = { ...os.constants.signals }
  process.debugPort = 9229
  function terminate(name) {
    const trace = name === 'SIGINT' && traceInterrupt
      ? new Error('Script execution was interrupted by `SIGINT`').stack?.replace(/^Error:/, 'KEYBOARD_INTERRUPT:')
      : undefined
    stop(128 + signals[name], name, trace)
  }
  process.abort = () => terminate('SIGABRT')
  process.kill = (target, signal) => {
    if (target != (target | 0)) throw signalError('ERR_INVALID_ARG_TYPE', 'Invalid pid', TypeError)
    if (Number(target) !== pid && Number(target) !== 0) {
      throw Object.assign(signalError('ESRCH', 'kill ESRCH'), { syscall: 'kill', errno: -os.constants.errno.ESRCH })
    }
    if (signal === 0) return true
    const numeric = typeof signal === 'number' && Number.isInteger(signal)
    const name = numeric ? Object.keys(signals).find(key => signals[key] === signal) : signal || 'SIGTERM'
    if (!Object.hasOwn(signals, name)) {
      if (numeric) throw Object.assign(signalError('EINVAL', 'kill EINVAL'), { syscall: 'kill' })
      throw signalError('ERR_UNKNOWN_SIGNAL', 'Unknown signal: ' + signal, TypeError)
    }
    if (name === 'SIGSTOP' || name === 'SIGTSTP') {
      throw signalError('ENOTSUP', 'The system isolate cannot be suspended')
    }
    if (name !== 'SIGKILL' && process.listenerCount(name)) {
      setImmediate(() => process.emit(name, name, signals[name]))
    } else if (!['SIGCHLD', 'SIGCONT', 'SIGPIPE', 'SIGURG', 'SIGWINCH'].includes(name)) {
      terminate(name)
    }
    return true
  }
}
