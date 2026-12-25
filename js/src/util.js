import { parseArgs } from '@pkgjs/parseargs'
import { diffArrays } from 'diff'
import { inspect as inspectValue, formatWithOptions as formatValues } from 'node-inspect-extracted'
import { MIMEType as Mime } from 'whatwg-mimetype'
import util from '@jspm/core/nodelibs/util'
import { transferableAbortController, transferableAbortSignal } from './transfer'
import { setTraceSigInt } from './signals'
import { addAbortListener } from './event-target'
import { invalidArgumentType } from './platform-operations'
import stripAnsi from 'strip-ansi'

const wrapCallback = util.promisify
const customPromise = Symbol.for('nodejs.util.promisify.custom')

// 原型已清空的实例没有 constructor。V8 的公开栈帧仍能给出接收者的类型名。
// 仅读取这一帧，在格式化前还原调用方的栈钩子，原始对象始终保持不变。
function displayValue(value) {
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== null ||
      Object.hasOwn(value, 'constructor') || Object.hasOwn(value, inspectValue.custom)) return value
  const prior = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  if (prior && !prior.configurable) return value
  let name
  try {
    Object.defineProperty(Error, 'prepareStackTrace', {
      __proto__: null, configurable: true, value: (_, frames) => frames[0]?.getTypeName?.(),
    })
    name = Reflect.apply(function () { return new Error().stack }, value, [])
  } catch {
    return value
  } finally {
    if (prior) Object.defineProperty(Error, 'prepareStackTrace', prior)
    else delete Error.prepareStackTrace
  }
  if (typeof name !== 'string' || !name || name === 'Object' || name.includes('\n')) return value
  return new Proxy(value, {
    get(target, key) {
      return key === 'constructor' ? { name } : Reflect.get(target, key)
    },
  })
}

const inspect = new Proxy(inspectValue, {
  apply(fn, receiver, args) {
    if (args.length) args[0] = displayValue(args[0])
    return Reflect.apply(fn, receiver, args)
  },
})

function formatWithOptions(options, ...args) {
  return formatValues(options, ...args.map(displayValue))
}

function inherits(ctor, superCtor) {
  if (ctor == null) invalidArgumentType('ctor', 'of type function', ctor)
  if (superCtor == null) invalidArgumentType('superCtor', 'of type function', superCtor)
  const prototype = superCtor.prototype
  if (prototype === undefined) invalidArgumentType('superCtor.prototype', 'of type object', prototype)
  Object.defineProperty(ctor, 'super_', { value: superCtor, configurable: true, writable: true })
  Object.setPrototypeOf(ctor.prototype, prototype)
}

const warnedCodes = new Set()
function deprecate(fn, message, code, { modifyPrototype = true } = {}) {
  if (code !== undefined && typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
  let warned = false
  function deprecated(...args) {
    if (!warned && !process.noDeprecation && !warnedCodes.has(code)) {
      warned = true
      const warning = Object.assign(new Error(message), { name: 'DeprecationWarning' })
      if (code !== undefined) {
        warnedCodes.add(code)
        warning.code = code
      }
      process.emitWarning(warning)
    }
    return new.target ? Reflect.construct(fn, args, new.target) : Reflect.apply(fn, this, args)
  }
  Object.defineProperty(deprecated, 'name', { value: 'deprecated' })
  if (modifyPrototype) {
    Object.setPrototypeOf(deprecated, fn)
    if (fn.prototype) deprecated.prototype = fn.prototype
    const length = Object.getOwnPropertyDescriptor(fn, 'length')
    if (length) Object.defineProperty(deprecated, 'length', length)
  }
  return deprecated
}

function stripVTControlCharacters(str) {
  if (typeof str !== 'string') invalidArgumentType('str', 'of type string', str)
  // 未终止的 OSC 不吞掉余下文本，Node 仍会把开头可识别的短控制序列移除。
  return stripAnsi(str).replace(/[\x1b\x9b]\][#;?()\[\]]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g, '')
}

function promisify(fn) {
  if (typeof fn !== 'function') throw Object.assign(new TypeError('Expected a function'), { code: 'ERR_INVALID_ARG_TYPE' })
  const custom = fn[customPromise]
  if (custom && typeof custom !== 'function') {
    throw Object.assign(new TypeError('Expected a custom promise function'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const result = custom || wrapCallback(fn)
  if (custom || !Object.hasOwn(fn, customPromise)) {
    Object.defineProperty(result, customPromise, { configurable: true, value: result })
  }
  return result
}
promisify.custom = customPromise

class MIMEParams {
  #mime
  constructor(mime = new Mime('text/plain')) {
    this.#mime = mime
  }
  delete(key) {
    this.#mime.parameters.delete(key)
  }
  get(key) {
    return this.#mime.parameters.get(key) ?? null
  }
  has(key) {
    return this.#mime.parameters.has(key)
  }
  set(key, value) {
    this.#mime.parameters.set(key, value)
  }
  entries() {
    return this.#mime.parameters.entries()
  }
  keys() {
    return this.#mime.parameters.keys()
  }
  values() {
    return this.#mime.parameters.values()
  }
  [Symbol.iterator]() {
    return this.entries()
  }
  toString() {
    return this.#mime.toString().slice(this.#mime.essence.length + 1)
  }
  toJSON() {
    return this.toString()
  }
}

class MIMEType extends Mime {
  #params = new MIMEParams(this)
  static parse(input) {
    try {
      return new MIMEType(input)
    } catch {
      return null
    }
  }
  get params() {
    return this.#params
  }
  toJSON() {
    return this.toString()
  }
}

function parseEnv(input) {
  if (typeof input !== 'string') throw new TypeError('Expected a string')
  const result = {}
  const entry = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|[^#\n]*)[ \t]*(?:#.*)?$/gm
  for (const [, key, raw] of input.replace(/\r\n?/g, '\n').matchAll(entry)) {
    const value = raw.trim()
    const quote = value[0]
    const quoted = ['"', "'", '`'].includes(quote) && value.endsWith(quote)
    let text = quoted ? value.slice(1, -1) : value
    if (quoted && quote === '"') text = text.replaceAll('\\n', '\n')
    Object.defineProperty(result, key, { value: text, writable: true, configurable: true, enumerable: true })
  }
  return result
}

const abortSubscriptions = new FinalizationRegistry(subscription => subscription[Symbol.dispose]())

async function aborted(signal, resource) {
  if (!(signal instanceof AbortSignal) || !resource || !['object', 'function'].includes(typeof resource)) {
    throw Object.assign(new TypeError('Expected AbortSignal and resource'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (signal.aborted) return
  return new Promise(resolve => {
    const subscription = addAbortListener(signal, event => {
      abortSubscriptions.unregister(subscription)
      resolve(event)
    })
    abortSubscriptions.register(resource, subscription, subscription)
  })
}

function diff(actual, expected) {
  const parts = input => {
    if (typeof input === 'string') return input.split('')
    if (Array.isArray(input) && input.every(item => typeof item === 'string')) return input
    throw new TypeError('Expected strings or arrays of strings')
  }
  return diffArrays(parts(actual), parts(expected)).flatMap(change =>
    change.value.map(value => [change.added ? -1 : change.removed ? 1 : 0, value]))
}

function styleText(style, text, options = {}) {
  const styles = Array.isArray(style) ? style : [style]
  for (const name of styles) {
    if (!Object.hasOwn(NODE_STYLES, name)) throw Object.assign(new TypeError('Unknown style'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  if (options.validateStream !== false && !options.stream?.isTTY) return text
  return styles.reduceRight((value, key) => {
    const [start, end] = NODE_STYLES[key]
    return '\x1b[' + start + 'm' + value + '\x1b[' + end + 'm'
  }, text)
}

function scheduled(fn, interval, limit, options = {}) {
  if (typeof fn !== 'function' || !Number.isFinite(interval) || interval < 0) throw new TypeError('Invalid scheduling arguments')
  const queue = []
  let timer
  let windowStart = -Infinity
  let active = 0
  function execute(tasks) {
    const last = tasks.at(-1)
    let result
    try {
      result = Promise.resolve(fn.apply(last.receiver, last.args))
    } catch (error) {
      result = Promise.reject(error)
    }
    for (const task of tasks) result.then(task.resolve, task.reject)
  }
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!queue.length) return
    if (limit === undefined) {
      execute(queue.splice(0))
      return
    }
    const now = performance.now()
    if (now - windowStart >= interval) {
      windowStart = now
      active = 0
    }
    while (queue.length && active < limit) {
      active++
      execute(queue.splice(0, 1))
    }
    if (queue.length) timer = setTimeout(flush, Math.max(1, windowStart + interval - now))
  }
  function cancel() {
    clearTimeout(timer)
    timer = undefined
    const error = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
    for (const job of queue.splice(0)) job.reject(error)
  }
  function call(...args) {
    const task = { args, receiver: this }
    task.promise = new Promise((resolve, reject) => Object.assign(task, { resolve, reject }))
    queue.push(task)
    if (options.signal?.aborted) cancel()
    else if (limit !== undefined) flush()
    else {
      clearTimeout(timer)
      timer = setTimeout(flush, interval)
    }
    return task.promise
  }
  options.signal?.addEventListener('abort', cancel, { once: true })
  call.cancel = cancel
  Object.defineProperties(call, {
    pending: { get: () => queue.at(-1)?.promise ?? null },
    pendingCount: { get: () => queue.length },
  })
  if (limit === undefined) call.flush = flush
  else {
    const count = () => performance.now() - windowStart < interval ? active : 0
    Object.defineProperty(call, 'activeCount', { get: count })
    call.hasImmediateCapacity = () => count() < limit
  }
  return call
}

export function utilityMethods(constants) {
  const errors = new Map(NODE_SYSTEM_ERRORS.map(([code, [name, message]]) =>
    [constants[name] != null ? -constants[name] : code, [name, message]]))
  function systemError(code) {
    if (!Number.isSafeInteger(code) || code >= 0) throw new RangeError('Expected a negative error number')
    return errors.get(code) ?? Array(2).fill('Unknown system error ' + code)
  }
  return {
    inherits, deprecate, stripVTControlCharacters,
    MIMEType, MIMEParams, parseArgs, parseEnv, diff, styleText, aborted, inspect, formatWithOptions, promisify,
    transferableAbortController, transferableAbortSignal, setTraceSigInt,
    format: (...args) => args.length ? formatWithOptions({}, ...args) : '',
    debug: util.debuglog,
    markPromiseAsHandled(promise) {
      if (!(promise instanceof Promise)) throw new TypeError('Expected a promise')
      promise.catch(() => {})
    },
    getCallSites(count = 10) {
      if (typeof count === 'object') count = 10
      if (!Number.isInteger(count) || count < 1 || count > 200) throw new RangeError('Invalid frame count')
      const frames = new Error().stack?.split('\n').slice(2) ?? []
      return frames.slice(0, count).flatMap(line => {
        const site = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line)
        if (!site) return []
        return [Object.assign(Object.create(null), {
          functionName: site[1] ?? '', scriptName: site[2],
          lineNumber: Number(site[3]), columnNumber: Number(site[4]), column: Number(site[4]),
        })]
      })
    },
    debounce: (fn, delay, options) => scheduled(fn, delay, undefined, options),
    throttle(fn, limit, interval, options) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid call limit')
      return scheduled(fn, interval, limit, options)
    },
    convertProcessSignalToExitCode(signal) {
      if (typeof signal !== 'string' || !signal.startsWith('SIG') || !Object.hasOwn(constants, signal)) {
        throw Object.assign(new TypeError('Unknown signal'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      return 128 + constants[signal]
    },
    getSystemErrorMap: () => new Map([...errors].map(([code, pair]) => [code, pair.slice()])),
    getSystemErrorName: code => systemError(code)[0],
    getSystemErrorMessage: code => systemError(code)[1],
    _exceptionWithHostPort(errno, syscall, address, port, additional) {
      const code = systemError(errno)[0]
      const remote = address ? ' ' + address + (port > 0 ? ':' + port : '') : ''
      const local = additional ? ' - Local (' + additional + ')' : ''
      const error = Object.assign(new Error(syscall + ' ' + code + remote + local), { errno, code, syscall, address })
      if (port > 0) error.port = port
      Error.captureStackTrace?.(error, util._exceptionWithHostPort)
      return error
    },
    toUSVString: value => new TextDecoder('utf8', { ignoreBOM: true }).decode(new TextEncoder().encode(String(value))),
  }
}
