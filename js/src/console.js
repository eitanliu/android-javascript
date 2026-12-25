import util from '@jspm/core/nodelibs/util'
import { diagnostics } from './channels'
import { invalidArgumentType } from './platform-operations'
import { renderTable } from './console-table'

const brand = Symbol('isConsole')
const ignore = () => {}

function validateOutput(stream, name) {
  if (typeof stream?.write !== 'function') {
    throw Object.assign(new TypeError('Console expects a writable stream instance for ' + name), {
      code: 'ERR_CONSOLE_WRITABLE_STREAM',
    })
  }
}

class ConsoleInstance {
  #ignore
  #options
  #indentation
  #color
  #counters = new Map()
  #timers = new Map()
  #indent = 0

  constructor(output, error = undefined, suppress = true) {
    const options = !output || typeof output.write === 'function'
      ? { stdout: output, stderr: error, ignoreErrors: suppress } : output
    const { stdout, stderr = stdout, colorMode = 'auto', groupIndentation = 2, inspectOptions, ignoreErrors = true } = options
    validateOutput(stdout, 'stdout')
    validateOutput(stderr, 'stderr')
    if (!['auto', true, false].includes(colorMode)) {
      throw Object.assign(new TypeError("The argument 'colorMode' must be one of: 'auto', true, false. Received " +
        util.inspect(colorMode)), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    if (typeof groupIndentation !== 'number') invalidArgumentType('groupIndentation', 'of type number', groupIndentation)
    if (!Number.isInteger(groupIndentation) || groupIndentation < 0 || groupIndentation > 1000) {
      const expected = Number.isInteger(groupIndentation) ? '>= 0 && <= 1000' : 'an integer'
      throw Object.assign(new RangeError('The value of "groupIndentation" is out of range. It must be ' +
        expected + '. Received ' + groupIndentation), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (inspectOptions !== undefined && (!inspectOptions || typeof inspectOptions !== 'object' || Array.isArray(inspectOptions))) {
      invalidArgumentType('options.inspectOptions', 'of type object', inspectOptions)
    }
    const styles = inspectOptions instanceof Map ? inspectOptions : new Map([[stdout, inspectOptions], [stderr, inspectOptions]])
    if (options.colorMode !== undefined && [...styles.values()].some(style => style?.colors !== undefined)) {
      throw Object.assign(new TypeError('Option "options.inspectOptions.color" cannot be used in combination with option "colorMode"'), {
        code: 'ERR_INCOMPATIBLE_OPTION_PAIR',
      })
    }
    this.#ignore = ignoreErrors
    this.#options = styles
    this.#color = colorMode
    this.#indentation = groupIndentation
    Object.defineProperties(this, {
      _stdout: { value: stdout, configurable: true, writable: true },
      _stderr: { value: stderr, configurable: true, writable: true },
      [brand]: { value: true },
      [Symbol.toStringTag]: { value: 'console', configurable: true },
    })
    for (const name of Object.keys(Console.prototype)) {
      this[name] = this[name].bind(this)
      Object.defineProperty(this[name], 'name', { value: name })
    }
  }

  #style(stream) {
    const colors = this.#color === 'auto' ? !!stream.isTTY && (stream.getColorDepth?.() ?? 4) > 2 : this.#color
    return { colors, ...this.#options.get(stream) }
  }

  #write(key, values, method) {
    if (method) {
      const name = 'console.' + method
      if (diagnostics.hasSubscribers(name)) diagnostics.channel(name).publish(values)
    }
    // 订阅者和自定义检查方法都可能替换输出流，实际写入时再取一次。
    const line = values.length === 1 && typeof values[0] === 'string'
      ? values[0] : util.formatWithOptions(this.#style(this[key]), ...values)
    const stream = this[key]
    const pad = ' '.repeat(this.#indent * this.#indentation)
    const text = pad + line.replaceAll('\n', '\n' + pad) + '\n'
    if (!this.#ignore) {
      stream.write(text)
      return
    }
    // 同步写入失败和稍后触发的 error 使用相同的 ignoreErrors 策略，保留调用方自己的监听器。
    let listen = false
    try {
      if (stream.once && !stream.listenerCount?.('error')) {
        stream.once('error', ignore)
        listen = true
      }
      stream.write(text, error => {
        if (error == null) return
        const target = this[key]
        if (!target._writableState?.errorEmitted && !target.listenerCount?.('error')) target.once?.('error', ignore)
      })
    } catch (error) {
      if (error instanceof RangeError && error.message === 'Maximum call stack size exceeded') throw error
    } finally {
      if (listen) stream.removeListener?.('error', ignore)
    }
  }

  log(...values) {
    this.#write('_stdout', values, 'log')
  }

  info(...values) {
    this.#write('_stdout', values, 'info')
  }

  debug(...values) {
    this.#write('_stdout', values, 'debug')
  }

  warn(...values) {
    this.#write('_stderr', values, 'warn')
  }

  error(...values) {
    this.#write('_stderr', values, 'error')
  }

  dir(value, options) {
    this.#write('_stdout', [util.inspect(value, { ...this.#style(this._stdout), customInspect: false, ...options })])
  }

  trace(...values) {
    const trace = new Error(util.format(...values))
    trace.name = 'Trace'
    Error.captureStackTrace?.(trace, Console.prototype.trace)
    this.error(trace.stack ?? trace.toString())
  }

  clear() {
    if (this._stdout.isTTY && process.env.TERM !== 'dumb') this._stdout.write('\x1b[1;1H\x1b[0J')
  }

  assert(condition, ...values) {
    if (condition) return
    if (typeof values[0] === 'string') values[0] = 'Assertion failed: ' + values[0]
    else values.unshift('Assertion failed')
    this.warn(...values)
  }

  count(label = 'default') {
    label = '' + label
    const count = (this.#counters.get(label) ?? 0) + 1
    this.#counters.set(label, count)
    this.log(label + ': ' + count)
  }

  countReset(label = 'default') {
    label = '' + label
    if (!this.#counters.delete(label)) process.emitWarning("Count for '" + label + "' does not exist")
  }

  time(label = 'default') {
    label = '' + label
    if (this.#timers.has(label)) process.emitWarning("Label '" + label + "' already exists for console.time()")
    else this.#timers.set(label, performance.now())
  }

  timeLog(label = 'default', ...values) {
    label = '' + label
    if (!this.#timers.has(label)) return process.emitWarning("No such label '" + label + "' for console.timeLog()")
    this.log(label + ': ' + Number((performance.now() - this.#timers.get(label)).toFixed(3)) + 'ms', ...values)
  }

  timeEnd(label = 'default') {
    label = '' + label
    if (!this.#timers.has(label)) return process.emitWarning("No such label '" + label + "' for console.timeEnd()")
    this.timeLog(label)
    this.#timers.delete(label)
  }

  group(...values) {
    if (values.length) this.log(...values)
    this.#indent++
  }

  groupEnd() {
    if (this.#indent) this.#indent--
  }

  table(rows, fields) {
    if (fields !== undefined && !Array.isArray(fields)) {
      invalidArgumentType('properties', 'an instance of Array', fields)
    }
    if (!rows || typeof rows !== 'object') return this.log(rows)
    return this.log(renderTable(rows, fields, () => this.#style(this._stdout)))
  }
}

ConsoleInstance.prototype.dirxml = ConsoleInstance.prototype.log
ConsoleInstance.prototype.groupCollapsed = ConsoleInstance.prototype.group
for (const name of Object.getOwnPropertyNames(ConsoleInstance.prototype)) {
  if (name !== 'constructor') Object.defineProperty(ConsoleInstance.prototype, name, { enumerable: true })
}
Object.defineProperties(ConsoleInstance, {
  name: { value: 'Console' },
  [Symbol.hasInstance]: { value: value => !!value?.[brand] },
})
export const Console = new Proxy(ConsoleInstance, {
  apply(Type, receiver, args) {
    return new Type(...args)
  },
})
Object.defineProperty(Console.prototype, 'constructor', { value: Console })

// 全局对象与内置模块引用同一控制台，第一次访问输出流时才初始化 Writable。
export function installConsole(owner) {
  let instance
  const current = () => instance ??= new Console(owner.stdout, owner.stderr)
  Object.defineProperty(console, brand, { value: true })
  for (const key of ['_stdout', '_stderr']) {
    Object.defineProperty(console, key, {
      configurable: true,
      get: () => current()[key],
      set(value) {
        current()[key] = value
      },
    })
  }
  for (const key of Object.keys(Console.prototype)) {
    const method = { [key](...args) { return current()[key](...args) } }[key]
    console[key] = method
  }
  console.Console = Console
}
