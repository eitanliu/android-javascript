import { parse } from 'acorn'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

// 只执行明确要求使用当前会话的脚本。系统端口不能同步创建独立的 V8 上下文。
const evaluate = globalThis.eval
const constants = Object.freeze({
  __proto__: null,
  USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'),
  DONT_CONTEXTIFY: Symbol('vm_context_no_contextify'),
})

function unsupported(feature) {
  throw Object.assign(new Error('The system engine cannot provide ' + feature), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
}

function object(value, name, arrays = false) {
  if (!value || typeof value !== 'object' || (!arrays && Array.isArray(value))) {
    invalidArgumentType(name, 'of type object', value)
  }
}

function check(value, type, name) {
  if (value !== undefined && typeof value !== type) invalidArgumentType('options.' + name, 'of type ' + type, value)
}

function integer(value, name, min, max) {
  check(value, 'number', name)
  if (value === undefined) return
  if (!Number.isInteger(value) || value < min || value > max) {
    const expected = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    throw Object.assign(new RangeError('The value of "options.' + name + '" is out of range. It must be ' +
      expected + '. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
  }
}

function validate(options) {
  object(options, 'options')
  check(options.filename, 'string', 'filename')
  integer(options.lineOffset, 'lineOffset', -2147483648, 2147483647)
  integer(options.columnOffset, 'columnOffset', -2147483648, 2147483647)
  if (options.cachedData !== undefined && !ArrayBuffer.isView(options.cachedData)) {
    invalidArgumentType('options.cachedData', 'an instance of Buffer, TypedArray, or DataView', options.cachedData)
  }
  check(options.produceCachedData, 'boolean', 'produceCachedData')
  if (options.importModuleDynamically !== undefined) unsupported('vm dynamic import hooks')
  if (options.produceCachedData) unsupported('V8 code cache generation')
}

function sourceLabel(filename) {
  if (!filename) return ''
  return '\n//# sourceURL=' + filename.replace(/[\r\n\u2028\u2029]/g, encodeURIComponent)
}

class Script {
  #source

  constructor(code, options = {}) {
    const source = '' + code
    if (typeof options === 'string') options = { filename: options }
    validate(options)
    const comments = []
    parse(source, { ecmaVersion: 'latest', sourceType: 'script', onComment: comments })
    this.sourceURL = undefined
    this.sourceMapURL = undefined
    for (const item of comments) {
      if (item.type !== 'Line') continue
      const match = /^[#@]\s+(sourceURL|sourceMappingURL)=\s*([^\s'"]+)\s*$/.exec(item.value)
      if (match) this[match[1] === 'sourceURL' ? 'sourceURL' : 'sourceMapURL'] = match[2]
    }
    this.#source = source + (this.sourceURL ? '' : sourceLabel(options.filename ?? 'evalmachine.<anonymous>'))
    if (options.cachedData !== undefined) this.cachedDataRejected = true
  }

  runInThisContext(options) {
    if (options !== undefined) {
      object(options, 'options')
      integer(options.timeout, 'timeout', 1, 0xffffffff)
      check(options.displayErrors, 'boolean', 'displayErrors')
      check(options.breakOnSigint, 'boolean', 'breakOnSigint')
      if (options.timeout !== undefined || options.breakOnSigint) unsupported('per-script interruption')
    }
    return evaluate(this.#source)
  }
}
constructorNames({ Script })

function compileFunction(code, params, options = {}) {
  if (typeof code !== 'string') invalidArgumentType('code', 'of type string', code)
  object(options, 'options')
  if (params === undefined) params = []
  if (!Array.isArray(params)) invalidArgumentType('params', 'an instance of Array', params)
  for (const [index, name] of params.entries()) {
    if (typeof name !== 'string') invalidArgumentType('params[' + index + ']', 'of type string', name)
    if (!/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) {
      throw new SyntaxError('Invalid function parameter name')
    }
  }
  validate(options)
  if (options.parsingContext !== undefined) invalidArgumentType('options.parsingContext', 'an instance of Context', options.parsingContext)
  const { contextExtensions = [] } = options
  if (!Array.isArray(contextExtensions)) invalidArgumentType('options.contextExtensions', 'an instance of Array', contextExtensions)
  for (const [index, entry] of contextExtensions.entries()) object(entry, 'options.contextExtensions[' + index + ']')
  const body = code + sourceLabel(options.filename)
  // Function 独立解析形参与函数体，先完成语法检查，编译时不能运行用户代码。
  let fn = new Function(...params, body)
  if (contextExtensions.length) {
    const scopes = contextExtensions.map((_, index) => 'with(this[' + index + ']) {').join('')
    const factory = new Function(scopes + 'return function(' + params.join(',') + '){\n' + body +
      '\n}' + '}'.repeat(contextExtensions.length))
    fn = factory.call(contextExtensions)
  }
  Object.defineProperty(fn, 'name', { value: '' })
  if (options.cachedData !== undefined) fn.cachedDataRejected = true
  return fn
}

export const vm = {
  Script,
  createScript(code, options) {
    return new Script(code, options)
  },
  runInThisContext(code, options) {
    if (typeof options === 'string') options = { filename: options }
    return new Script(code, options).runInThisContext(options)
  },
  compileFunction,
  constants,
}
