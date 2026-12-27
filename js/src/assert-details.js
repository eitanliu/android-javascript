import { diffArrays } from 'diff'
import { inspect } from 'node-inspect-extracted'
import assert from '@jspm/core/nodelibs/assert'

// 错误比较显示消息和嵌套 cause，保留原始栈供调用者检查，避免把当前机器的路径写入差异文本。
function errorValue(value, seen = new Map()) {
  if (!(value instanceof Error)) return value
  if (seen.has(value)) return seen.get(value)
  const view = Object.assign(Object.create(Object.getPrototypeOf(value)), value)
  seen.set(value, view)
  Object.defineProperty(view, 'message', { __proto__: null, value: value.message })
  if (Object.hasOwn(value, 'cause')) {
    Object.defineProperty(view, 'cause', { __proto__: null, value: errorValue(value.cause, seen) })
  }
  return view
}

function describe(value) {
  return inspect(errorValue(value), {
    colors: false, customInspect: false, getters: true, sorted: true,
    compact: false, depth: 1000, maxArrayLength: Infinity,
  })
}

function strictDiff(actual, expected, operator, message) {
  const a = describe(actual)
  const b = describe(expected)
  const reference = value => typeof value === 'function' || (typeof value === 'object' && value !== null)
  const objects = reference(actual) && reference(expected)
  let header = {
    strictEqual: objects ? 'Expected "actual" to be reference-equal to "expected":' : 'Expected values to be strictly equal:',
    deepStrictEqual: 'Expected values to be strictly deep-equal:',
    partialDeepStrictEqual: 'Expected values to be partially and strictly deep-equal:',
  }[operator]
  if (!objects && !a.includes('\n') && !b.includes('\n')) {
    const width = a.length + b.length - (typeof actual === 'string' ? 2 : 0) - (typeof expected === 'string' ? 2 : 0)
    if (width <= 12 && (actual !== 0 || expected !== 0)) return (message || header) + '\n\n' + a + ' !== ' + b + '\n'
    let marker = ''
    if (a.length + b.length <= 80) {
      let i = 0
      while (i < a.length && a[i] === b[i]) i++
      if (i >= 3 && i < a.length) marker = '\n' + ' '.repeat(i + 2) + '^'
    }
    return (message || header) + '\n+ actual - expected\n\n+ ' + a + '\n- ' + b + marker + '\n'
  }
  if (a === b) {
    header = 'Values have same structure but are not reference-equal:'
    return (message || header) + '\n\n' + a + '\n'
  }
  const lines = []
  for (const change of diffArrays(a.split('\n'), b.split('\n'))) {
    const prefix = change.removed ? '+ ' : change.added ? '- ' : '  '
    for (const line of change.value) lines.push(prefix + line)
  }
  return (message || header) + '\n+ actual - expected\n\n' + lines.join('\n') + '\n'
}

export function assertionMessage(actual, expected, operator, message, diff) {
  if (['strictEqual', 'deepStrictEqual', 'partialDeepStrictEqual'].includes(operator)) {
    return strictDiff(actual, expected, operator, message)
  }
  if (message != null) return String(message)
  const text = describe(actual)
  if (operator === 'notStrictEqual' || operator === 'notDeepStrictEqual') {
    const lines = text.split('\n')
    const header = operator === 'notDeepStrictEqual' ? 'Expected "actual" not to be strictly deep-equal to:' :
      (typeof actual === 'object' && actual !== null || typeof actual === 'function')
        ? 'Expected "actual" not to be reference-equal to "expected":' : 'Expected "actual" to be strictly unequal to:'
    if (lines.length === 1) return header + (text.length > 5 ? '\n\n' : ' ') + text
    if (diff !== 'full' && lines.length > 50) lines.splice(46, lines.length, '...')
    return header + '\n\n' + lines.join('\n') + '\n'
  }
  const limit = value => diff !== 'full' && value.length > 512 ? value.slice(0, 509) + '...' : value
  if (operator === 'deepEqual' || operator === 'notDeepEqual') {
    const negative = operator === 'notDeepEqual' ? 'not ' : ''
    return 'Expected values ' + negative + 'to be loosely deep-equal:\n\n' + limit(text) +
      '\n\nshould ' + negative + 'loosely deep-equal\n\n' + limit(describe(expected))
  }
  return limit(text) + ' ' + operator + ' ' + limit(describe(expected))
}

// 单独生成 inspect 使用的短预览，不在显示过程中修改错误对象的 actual 和 expected。
function preview(value) {
  if (typeof value !== 'string') return value
  const lines = value.split('\n', 11)
  if (lines.length > 10) return lines.slice(0, 10).join('\n') + '\n...'
  return value.length > 512 ? value.slice(512) + '...' : value
}

function display(depth, context) {
  const actual = preview(this.actual)
  const expected = preview(this.expected)
  const options = { ...context, customInspect: false, depth: 0 }
  if (actual === this.actual && expected === this.expected) return inspect(this, options)
  const view = Object.assign(Object.create(Object.getPrototypeOf(this)), this, {
    actual, expected,
  })
  Object.defineProperties(view, {
    name: { value: this.name },
    message: { value: this.message },
    stack: { value: this.stack },
  })
  return inspect(view, options)
}

// 旧断言依赖在初始化时读不到全局符号，因而将检查方法注册到了字符串键上。
delete assert.AssertionError.prototype.undefined
Object.defineProperty(display, 'name', { value: '[nodejs.util.inspect.custom]' })
Object.defineProperty(assert.AssertionError.prototype, inspect.custom, {
  value: display, configurable: true, writable: true,
})

export function assertionFailure(actual, expected, operator, message, start, diff = 'simple') {
  if (message instanceof Error) throw message
  const text = assertionMessage(actual, expected, operator, message, diff)
  const error = new Error(text)
  Object.setPrototypeOf(error, assert.AssertionError.prototype)
  Object.defineProperty(error, 'name', {
    __proto__: null, value: 'AssertionError [ERR_ASSERTION]', writable: true, configurable: true,
  })
  Object.assign(error, { generatedMessage: !message, code: 'ERR_ASSERTION', actual, expected, operator, diff })
  if (Error.captureStackTrace) Error.captureStackTrace(error, start)
  void error.stack
  error.name = 'AssertionError'
  return error
}
