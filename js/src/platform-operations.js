import { inspect } from 'node-inspect-extracted'

export function failure(Type, code, message) {
  const error = Object.assign(new Type(message), { code })
  Object.defineProperty(error, 'toString', {
    configurable: true, writable: true,
    value() {
      return this.name + ' [' + this.code + ']: ' + this.message
    },
  })
  return error
}

export function invalidArgumentType(name, expected, value) {
  let received
  if (value == null) received = String(value)
  else if (typeof value === 'function') received = 'function ' + value.name
  else if (typeof value === 'object') {
    const type = value.constructor?.name
    received = typeof type === 'string' && type ? 'an instance of ' + type : inspect(value, { depth: -1 })
  } else if (typeof value === 'string') {
    // 与 Node 的类型错误一致，先截取原始字符串，再根据单引号选择显示方式。
    const text = value.length > 28 ? value.slice(0, 25) + '...' : value
    received = 'type string (' + (text.includes("'") ? JSON.stringify(text) : "'" + text + "'") + ')'
  } else received = 'type ' + typeof value + ' (' + inspect(value) + ')'
  const kind = name.includes('.') ? 'property' : 'argument'
  throw failure(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "' + name + '" ' + kind + ' must be ' + expected + '. Received ' + received)
}

// 对应 Node 没有编译自定义 ENGINE 的分支。系统 TLS 提供程序不能作为 OpenSSL 引擎注册。
export function setEngine(id, flags) {
  if (typeof id !== 'string') invalidArgumentType('id', 'of type string', id)
  if (flags && typeof flags !== 'number') invalidArgumentType('flags', 'of type number', flags)
  // 与原生参数转换一致，0n 在转换无符号标志时仍会抛出 TypeError。
  flags >>>= 0
  throw failure(Error, 'ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED', 'Custom engines not supported by this OpenSSL')
}

export function processOperations() {
  let warned = false
  return {
    // 沙箱没有 Node-API 装载环境，与 --no-addons 一样在读取模块参数前拒绝。
    dlopen() {
      throw Object.assign(new Error('Cannot load native addon because loading addons is disabled.'), {
        code: 'ERR_DLOPEN_DISABLED',
      })
    },
    // 独立 isolate 共享宿主进程，按 Node Worker 的顺序先报告实验性警告和不支持的操作。
    execve(execPath, args = [], env = process.env) {
      if (!warned) {
        warned = true
        process.emitWarning('process.execve is an experimental feature and might change at any time',
          'ExperimentalWarning', undefined, undefined)
      }
      throw failure(TypeError, 'ERR_WORKER_UNSUPPORTED_OPERATION', 'Calling process.execve is not supported in workers')
    },
  }
}
