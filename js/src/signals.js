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
          throw signalError('ERR_OUT_OF_RANGE', 'process.debugPort must be 0 or in range 1024 to 65535', RangeError)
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
    const numeric = signal === (signal | 0)
    const name = numeric ? Object.keys(signals).find(key => signals[key] === signal) : signal || 'SIGTERM'
    if (!numeric && !Object.hasOwn(signals, name)) {
      throw signalError('ERR_UNKNOWN_SIGNAL', 'Unknown signal: ' + signal, TypeError)
    }
    if (Number(target) !== pid && Number(target) !== 0) {
      throw Object.assign(signalError('ESRCH', 'kill ESRCH'), { syscall: 'kill', errno: -os.constants.errno.ESRCH })
    }
    if (signal === 0) return true
    if (!name) {
      throw Object.assign(signalError('EINVAL', 'kill EINVAL'), { syscall: 'kill', errno: -os.constants.errno.EINVAL })
    }
    if (name === 'SIGSTOP' || name === 'SIGTSTP') {
      throw signalError('ENOTSUP', 'The system isolate cannot be suspended')
    }
    // 同一信号编号可能有多个已订阅名称。按监听器注册顺序异步交付各自的名称和同一个编号。
    const number = signals[name]
    const listeners = process.eventNames().filter(event => signals[event] === number)
    if (name !== 'SIGKILL' && listeners.length) {
      for (const event of listeners) setImmediate(() => process.emit(event, event, number))
    } else if (!['SIGCHLD', 'SIGCONT', 'SIGPIPE', 'SIGURG', 'SIGWINCH'].includes(name)) {
      terminate(name)
    }
    return true
  }
}
