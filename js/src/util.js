import { parseArgs } from '@pkgjs/parseargs'
import { diffArrays } from 'diff'
import { inspect as inspectValue, formatWithOptions as formatValues } from 'node-inspect-extracted'
import { MIMEType as Mime } from 'whatwg-mimetype'
import util from '@jspm/core/nodelibs/util'
import { transferableAbortController, transferableAbortSignal } from './transfer'
import { setTraceSigInt } from './signals'
import { addAbortListener } from './event-target'
import { failure, invalidArgumentType } from './platform-operations'
import stripAnsi from 'strip-ansi'
import { constructorNames } from './properties'
import { callSiteLocation } from './source-maps'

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

function mimeError(field, value, offset) {
  const suffix = offset >= 0 ? ' at ' + offset : ''
  throw failure(TypeError, 'ERR_INVALID_MIME_SYNTAX', 'The MIME syntax for a ' + field + ' in "' + value + '" is invalid' + suffix)
}

const invalidToken = /[^!#$%&'*+\-.^_\x60|~\w]/

const mimeOwner = Symbol()

class MIMEParams {
  #mime
  constructor(token = undefined, mime) {
    this.#mime = token === mimeOwner ? mime : new Mime('text/plain')
  }
  delete(key) {
    this.#mime.parameters.delete(''.concat(key))
  }
  get(key) {
    return this.#mime.parameters.get(''.concat(key)) ?? null
  }
  has(key) {
    return this.#mime.parameters.has(''.concat(key))
  }
  set(key, value) {
    const params = this.#mime.parameters
    key = ''.concat(key).replace(/[A-Z]/g, letter => letter.toLowerCase())
    value = ''.concat(value)
    if (!key || invalidToken.test(key)) mimeError('parameter name', key, key.search(invalidToken))
    const invalid = value.search(/[^\t\x20-\x7e\x80-\xff]/)
    if (invalid !== -1) mimeError('parameter value', value, invalid)
    params.set(key, value)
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
  toString() {
    return this.#mime.toString().slice(this.#mime.essence.length + 1)
  }
}

class MIMEType {
  #mime
  #params
  constructor(input) {
    const text = ''.concat(input)
    try {
      this.#mime = new Mime(text)
    } catch {
      const [type, subtype] = text.trim().split('/', 2)
      if (!type || !subtype && !text.includes('/') || invalidToken.test(type)) mimeError('type', text, type.search(invalidToken))
      mimeError('subtype', text, subtype?.split(';', 1)[0].trimEnd().search(invalidToken))
    }
    this.#params = new MIMEParams(mimeOwner, this.#mime)
  }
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
  get type() {
    return this.#mime.type
  }
  set type(value) {
    const input = ''.concat(value)
    if (!input || invalidToken.test(input)) mimeError('type', input, input.search(invalidToken))
    this.#mime.type = input
  }
  get subtype() {
    return this.#mime.subtype
  }
  set subtype(value) {
    const input = ''.concat(value)
    if (!input || invalidToken.test(input)) mimeError('subtype', input, input.search(invalidToken))
    this.#mime.subtype = input
  }
  get essence() {
    return this.#mime.essence
  }
  toString() {
    return this.#mime.toString()
  }
}

constructorNames({ MIMEType, MIMEParams })
for (const Type of [MIMEType, MIMEParams]) {
  Object.defineProperty(Type.prototype, 'toJSON', {
    value: Type.prototype.toString, writable: true, configurable: true,
  })
}
Object.defineProperty(MIMEParams.prototype, Symbol.iterator, {
  value: MIMEParams.prototype.entries, writable: true, configurable: true,
})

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

function debuglog(section, callback) {
  let output
  let enabled
  const active = () => {
    const name = String(section).toUpperCase()
    const patterns = (process.env.NODE_DEBUG || '').toUpperCase().split(',')
    return patterns.some(pattern => pattern && new RegExp('^' +
      pattern.replace(/[.+?^$(){}|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$').test(name))
  }
  const descriptor = { configurable: true, enumerable: true, get: () => enabled ??= active() }
  const logger = (...args) => {
    if (enabled === false) return
    if (!output) {
      enabled = active()
      output = enabled
        ? (...values) => process.stderr.write(String(section).toUpperCase() + ' ' + process.pid + ': ' + formatValues({}, ...values) + '\n')
        : () => {}
      Object.defineProperty(output, 'enabled', descriptor)
      if (typeof callback === 'function') callback(output)
    }
    output(...args)
  }
  Object.defineProperty(logger, 'enabled', descriptor)
  return logger
}

function styleText(style, text, options) {
  if (typeof text !== 'string') invalidArgumentType('text', 'of type string', text)
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
    invalidArgumentType('options', 'of type object', options)
  }
  const validate = options?.validateStream ?? true
  if (typeof validate !== 'boolean') invalidArgumentType('options.validateStream', 'of type boolean', validate)
  const stream = validate && (options?.stream ?? process.stdout)
  if (validate && !stream?._readableState && !stream?._writableState &&
      !(stream instanceof ReadableStream) && !(stream instanceof WritableStream)) {
    invalidArgumentType('stream', 'an instance of ReadableStream, WritableStream, or Stream', stream)
  }
  const styles = Array.isArray(style) ? style : [style]
  let open = ''
  let close = ''
  let formatted = text
  for (const name of styles) {
    if (name === 'none') continue
    let codes = Object.hasOwn(NODE_STYLES, name) ? NODE_STYLES[name] : undefined
    if (typeof name === 'string' && name.startsWith('#')) {
      if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(name)) {
        throw Object.assign(new TypeError("The argument 'format' must be a valid hex color (#RGB or #RRGGBB). Received " + inspect(name)), {
          code: 'ERR_INVALID_ARG_VALUE',
        })
      }
      const hex = name.length === 4 ? name.slice(1).replace(/./g, '$&$&') : name.slice(1)
      codes = ['38;2;' + hex.match(/../g).map(part => parseInt(part, 16)).join(';'), 39]
    }
    if (!codes) throw Object.assign(new TypeError('Unknown style'), { code: 'ERR_INVALID_ARG_VALUE' })
    const [start, end] = codes
    const before = '\x1b[' + start + 'm'
    const after = '\x1b[' + end + 'm'
    open += before
    close = after + close
    formatted = formatted.replaceAll(after, (match, offset) => {
      if (offset + match.length === formatted.length) return match
      return start === 1 || start === 2 ? after + before : before
    })
  }
  return validate && !stream.isTTY ? text : open + formatted + close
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

const captureFrames = Error.captureStackTrace

function getCallSites(frameCount = 10, options) {
  if (options === undefined && typeof frameCount === 'object') {
    options = frameCount
    frameCount = 10
  }
  if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      invalidArgumentType('options', 'of type object', options)
    }
    if (options.sourceMap !== undefined && typeof options.sourceMap !== 'boolean') {
      invalidArgumentType('options.sourceMap', 'of type boolean', options.sourceMap)
    }
  }
  if (typeof frameCount !== 'number') invalidArgumentType('frameCount', 'of type number', frameCount)
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 200) {
    const range = Number.isInteger(frameCount) ? '>= 1 && <= 200' : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "frameCount" is out of range. It must be ' + range + '. Received ' + frameCount)
  }
  const mapped = options?.sourceMap === true ||
    (process.execArgv.includes('--enable-source-maps') && options?.sourceMap !== false)
  // 不读取或执行用户栈格式化钩子。捕获阶段不让出执行权，先恢复描述符再查找源映射。
  const previous = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')
  const replaceable = descriptor => descriptor ? descriptor.configurable || descriptor.writable : Object.isExtensible(Error)
  if (!captureFrames || !replaceable(previous) || !replaceable(limit)) {
    throw failure(Error, 'ERR_NOT_SUPPORTED', 'Structured call sites are unavailable in this context')
  }
  function override(key, descriptor, value) {
    Object.defineProperty(Error, key, { __proto__: null, configurable: descriptor?.configurable ?? true, value })
  }
  function restore(key, descriptor) {
    if (descriptor) Object.defineProperty(Error, key, descriptor)
    else delete Error[key]
  }
  const holder = Object.create(null)
  let sites
  try {
    override('stackTraceLimit', limit, frameCount)
    override('prepareStackTrace', previous, (_, frames) => frames)
    captureFrames(holder, getCallSites)
    sites = holder.stack
  } finally {
    restore('prepareStackTrace', previous)
    restore('stackTraceLimit', limit)
  }
  if (!Array.isArray(sites)) throw failure(Error, 'ERR_NOT_SUPPORTED', 'Structured call sites are unavailable in this context')
  return sites.map(site => callSiteLocation(site, mapped))
}

constructorNames({ getCallSites })

export function utilityMethods(constants) {
  const signalNames = Object.keys(constants).filter(name => /^SIG[A-Z0-9]+$/.test(name))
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
    debug: debuglog, debuglog,
    markPromiseAsHandled(promise) {
      if (!(promise instanceof Promise)) throw new TypeError('Expected a promise')
      promise.catch(() => {})
    },
    getCallSites,
    debounce: (fn, delay, options) => scheduled(fn, delay, undefined, options),
    throttle(fn, limit, interval, options) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid call limit')
      return scheduled(fn, interval, limit, options)
    },
    convertProcessSignalToExitCode(signal) {
      if (!signalNames.includes(signal)) {
        const choices = signalNames.map(name => "'" + name + "'").join(', ')
        const value = inspect(signal)
        const received = value.length > 128 ? value.slice(0, 128) + '...' : value
        throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
          "The argument 'signalCode' must be one of: " + choices + '. Received ' + received)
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
