import assert from '@jspm/core/nodelibs/assert'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { assertionFailure, assertionMessage } from './assert-details'
import { constructorNames } from './properties'

const legacy = { ...assert }
// 依赖为旧引擎包装了原生 Error。系统引擎可以直接继承 Error，保留所有既有断言实例的身份。
Object.setPrototypeOf(assert.AssertionError, Error)
Object.setPrototypeOf(assert.AssertionError.prototype, Error.prototype)
// 保留旧断言创建的错误原型，直接构造的错误也应带有当前使用的差异显示模式。
const AssertionError = new Proxy(assert.AssertionError, {
  __proto__: null,
  construct(Type, [options], target) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      invalidArgumentType('options', 'of type object', options)
    }
    const { message, operator, stackStartFn, details, stackStartFunction, diff = 'simple', actual, expected } = options
    // 严格比较保留自定义标题后的实际差异。无标题时保留底层对两个 Error 实例的复制语义。
    const copyErrors = message == null && actual instanceof Error && expected instanceof Error
    const text = copyErrors ? message : assertionMessage(actual, expected, operator, message, diff)
    const error = Reflect.construct(Type, [{
      actual, expected, operator, message: text, stackStartFn: stackStartFn || stackStartFunction,
    }], target)
    error.generatedMessage = !message
    if (details) {
      error.actual = error.expected = error.operator = undefined
      for (let i = 0; i < details.length; i++) {
        const item = details[i]
        error['message ' + i] = item.message
        error['actual ' + i] = item.actual
        error['expected ' + i] = item.expected
        error['operator ' + i] = item.operator
        error['stack trace ' + i] = item.stack
      }
    }
    error.diff = diff
    return error
  },
})
AssertionError.prototype.constructor = AssertionError
assert.AssertionError = assert.strict.AssertionError = AssertionError
const optionsKey = Symbol('options')
const tag = value => Object.prototype.toString.call(value)
const bytes = value => ArrayBuffer.isView(value)
  ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  : new Uint8Array(value)

// 视图按有效字节区间比较。部分匹配允许中间跳过字节，但必须保留顺序和类型。
function binaryEqual(actual, expected, subset) {
  const a = bytes(actual)
  const b = bytes(expected)
  if (!subset && a.length !== b.length || a.length < b.length) return false
  let at = 0
  for (let i = 0; i < a.length && at < b.length; i++) {
    if (a[i] === b[at]) at++
  }
  return at === b.length
}

const typedName = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get
const indexed = key => typeof key === 'string' && Number.isInteger(Number(key)) && Number(key) >= 0 &&
  Number(key) < 4294967295 && String(Number(key)) === key

function properties(object, ignoreIndices, loose) {
  const keys = Object.keys(object)
  // TypedArray 的整数索引连续且排在命名属性之前，不再逐字节解析键名。
  const result = !ignoreIndices ? keys : ArrayBuffer.isView(object)
    ? keys.slice(object.length ?? 0)
    : keys.filter(key => !indexed(key))
  if (!loose) {
    for (const key of Object.getOwnPropertySymbols(object)) {
      if (Object.prototype.propertyIsEnumerable.call(object, key)) result.push(key)
    }
  }
  return result
}

function compareValues(actual, expected, mode, active) {
  if (Object.is(actual, expected)) return true
  const loose = mode === 'loose'
  const subset = mode === 'partial'
  if (actual === null || typeof actual !== 'object') {
    return loose && (expected === null || typeof expected !== 'object') && actual == expected
  }
  if (expected === null || typeof expected !== 'object') return false
  if (mode === 'strict' && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false
  // 双向记录当前递归路径。只检查其中一边会把长度不同的环误认为相同。
  active ??= { actual: new Map(), expected: new Map() }
  if (active.actual.has(actual) || active.expected.has(expected)) {
    return active.actual.get(actual) === expected && active.expected.get(expected) === actual
  }
  const type = tag(actual)
  if (type !== tag(expected)) return false
  if (actual instanceof Promise || actual instanceof WeakMap || actual instanceof WeakSet) return false
  const compare = (left, right) => compareValues(left, right, mode, active)
  active.actual.set(actual, expected)
  active.expected.set(expected, actual)
  try {
    const view = ArrayBuffer.isView(actual)
    const array = Array.isArray(actual)
    if (array) {
      if (!Array.isArray(expected) || (subset ? actual.length < expected.length : actual.length !== expected.length)) return false
      if (subset) {
        const indices = Object.keys(actual).filter(indexed)
        let position = 0
        for (const key of Object.keys(expected).filter(indexed)) {
          const value = expected[key]
          while (position < indices.length && !compare(actual[indices[position]], value)) position++
          if (position++ === indices.length) return false
        }
      }
    } else if (view) {
      const name = typedName.call(actual)
      if (!ArrayBuffer.isView(expected) || name !== typedName.call(expected)) return false
      if (loose && name?.startsWith('Float')) {
        if (actual.length !== expected.length || !actual.every((value, i) => value === expected[i])) return false
      } else if (!binaryEqual(actual, expected, subset)) return false
    } else if (actual instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && actual instanceof SharedArrayBuffer)) {
      if (!binaryEqual(actual, expected, subset)) return false
    } else if (actual instanceof RegExp) {
      if (!(expected instanceof RegExp) || actual.source !== expected.source ||
          actual.flags !== expected.flags || actual.lastIndex !== expected.lastIndex) return false
    } else if (actual instanceof Date && type === '[object Date]') {
      if (!(expected instanceof Date) || !Object.is(Date.prototype.getTime.call(actual), Date.prototype.getTime.call(expected))) return false
    } else if (actual instanceof URL) {
      if (!(expected instanceof URL) || actual.href !== expected.href) return false
    } else if (actual instanceof Error) {
      if (!(expected instanceof Error)) return false
      if ((!subset || Object.hasOwn(expected, 'cause')) && Object.hasOwn(actual, 'cause') !== Object.hasOwn(expected, 'cause')) return false
      for (const key of ['name', 'message', 'cause', 'errors']) {
        if (Object.prototype.propertyIsEnumerable.call(expected, key)) continue
        const value = expected[key]
        if (subset && (value === undefined || key === 'message' && value === '')) continue
        if (!compare(actual[key], value)) return false
      }
    } else if (actual instanceof Map || actual instanceof Set) {
      if (subset ? actual.size < expected.size : actual.size !== expected.size) return false
      const remaining = [...actual]
      for (const value of expected) {
        const index = remaining.findIndex(candidate => actual instanceof Map
          ? compare(candidate[0], value[0]) && compare(candidate[1], value[1])
          : compare(candidate, value))
        if (index === -1) return false
        remaining.splice(index, 1)
      }
    } else if (actual instanceof Number || actual instanceof String || actual instanceof Boolean ||
        actual instanceof Symbol || actual instanceof BigInt) {
      try {
        const unbox = [Number, String, Boolean, Symbol, BigInt].find(Type => actual instanceof Type).prototype.valueOf
        if (!Object.is(unbox.call(actual), unbox.call(expected))) return false
      } catch {
        return false
      }
    }
    const ignoreIndices = view || (subset && array)
    const right = properties(expected, ignoreIndices, loose)
    if (!subset && properties(actual, ignoreIndices, loose).length !== right.length) return false
    return right.every(key =>
      Object.prototype.propertyIsEnumerable.call(actual, key) && compare(actual[key], expected[key]))
  } finally {
    active.actual.delete(actual)
    active.expected.delete(expected)
  }
}

function same(actual, expected, skipPrototype) {
  return compareValues(actual, expected, skipPrototype ? 'skipPrototype' : 'strict')
}

function partial(actual, expected) {
  return compareValues(actual, expected, 'partial')
}

function partialDeepStrictEqual(actual, expected, message) {
  if (arguments.length < 2) missingArguments()
  if (partial(actual, expected)) return
  throw assertionFailure(actual, expected, 'partialDeepStrictEqual', message, partialDeepStrictEqual, this?.[optionsKey]?.diff)
}

function missingArguments() {
  throw Object.assign(new TypeError('The "actual" and "expected" arguments must be specified'), { code: 'ERR_MISSING_ARGS' })
}

function Assert(settings) {
  if (!new.target) {
    throw Object.assign(new TypeError('Class constructor Assert cannot be invoked without `new`'), {
      code: 'ERR_CONSTRUCT_CALL_REQUIRED',
    })
  }
  const options = Object.assign(Object.create(null), { strict: true, skipPrototype: false }, settings)
  if (options.diff !== undefined && !['simple', 'full'].includes(options.diff)) {
    throw Object.assign(new TypeError("The property 'options.diff' must be one of: 'simple', 'full'. Received " +
      inspect(options.diff)), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  Object.defineProperty(this, optionsKey, { __proto__: null, value: options })
  this.AssertionError = assert.AssertionError
  if (options.strict) {
    this.equal = this.strictEqual
    this.deepEqual = this.deepStrictEqual
    this.notEqual = this.notStrictEqual
    this.notDeepEqual = this.notDeepStrictEqual
  }
}

let warnedFail = false
function fail(actual, expected, message, operator, start) {
  const automatic = arguments.length < 2 && actual == null
  if (automatic) message = 'Failed'
  else if (arguments.length === 1) {
    message = actual
    actual = undefined
  } else {
    if (!warnedFail) {
      warnedFail = true
      const warning = new Error('assert.fail() with more than one argument is deprecated. ' +
        'Please use assert.strictEqual() instead or only pass a message.')
      warning.name = 'DeprecationWarning'
      warning.code = 'DEP0094'
      process.emitWarning(warning)
    }
    if (arguments.length === 2) operator = '!='
  }
  const error = assertionFailure(actual, expected, operator ?? 'fail', message, start ?? fail, this?.[optionsKey]?.diff)
  if (automatic) error.generatedMessage = true
  throw error
}

function ifError(error) {
  if (error == null) return
  let info = inspect(error)
  if (typeof error.message === 'string') info = error.message || error.constructor?.name || ''
  const failure = assertionFailure(error, null, 'ifError', 'ifError got unwanted exception: ' + info, ifError)
  if (typeof error.stack === 'string') {
    const start = error.stack.indexOf('\n    at ')
    if (start !== -1) failure.stack += error.stack.slice(start)
  }
  throw failure
}

function rejectionInput(input) {
  const invoke = typeof input === 'function'
  const promise = invoke ? input() : input
  if (promise && typeof promise === 'object' && typeof promise.then === 'function' && typeof promise.catch === 'function') {
    return promise
  }
  if (!invoke) invalidArgumentType('promiseFn', 'of type function or an instance of Promise', input)
  let received
  if (promise == null) received = String(promise)
  else if (typeof promise === 'function') received = 'function ' + promise.name
  else if (typeof promise === 'object') received = promise.constructor?.name ? 'an instance of ' + promise.constructor.name : inspect(promise)
  else received = 'type ' + typeof promise + ' (' + inspect(promise) + ')'
  throw Object.assign(new TypeError('Expected instance of Promise to be returned from the "promiseFn" function but got ' + received + '.'), {
    code: 'ERR_INVALID_RETURN_VALUE',
  })
}

// 被测函数同步抛出的错误必须直接传给调用者，不能当作 Promise 的拒绝结果。
async function rejects(input, ...criteria) {
  const promise = rejectionInput(input)
  const [expected, message] = criteria
  try {
    await promise
  } catch (reason) {
    if (typeof expected === 'function') {
      if (expected.prototype && reason instanceof expected) return
      let text = message
      if (Error.isPrototypeOf(expected)) {
        text ??= 'The error is expected to be an instance of "' + expected.name + '". Received "' +
          (reason?.constructor?.name && reason instanceof Error ? reason.constructor.name : inspect(reason)) + '"' +
          (reason instanceof Error ? '\n\nError message:\n\n' + reason.message : '')
      } else {
        const result = expected.call({}, reason)
        if (result === true) return
        text ??= 'The ' + (expected.name ? '"' + expected.name + '" ' : '') +
          'validation function is expected to return "true". Received ' + inspect(result) +
          (reason instanceof Error ? '\n\nCaught error:\n\n' + reason : '')
      }
      const failure = assertionFailure(reason, expected, 'rejects', text, rejects, this?.[optionsKey]?.diff)
      failure.generatedMessage = !message
      throw failure
    }
    try {
      legacy.throws(() => { throw reason }, ...criteria)
    } catch (error) {
      if (error instanceof assert.AssertionError) {
        error.operator = 'rejects'
        error.diff = this?.[optionsKey]?.diff ?? 'simple'
      }
      throw error
    }
    return
  }
  const label = typeof expected === 'string' ? undefined : expected
  const info = typeof expected === 'string' ? expected : message
  const detail = (label?.name ? ' (' + label.name + ')' : '') + (info ? ': ' + info : '.')
  throw assertionFailure(undefined, label, 'rejects', 'Missing expected rejection' + detail, rejects)
}

async function doesNotReject(input, ...criteria) {
  const promise = rejectionInput(input)
  try {
    await promise
  } catch (reason) {
    const [expected, message] = criteria
    const check = typeof expected === 'string' ? undefined : expected
    if (check instanceof RegExp) {
      if (!check.test(reason)) throw reason
    } else if (typeof check === 'function') {
      if (!(check.prototype && reason instanceof check) && (Error.isPrototypeOf(check) || check.call({}, reason) !== true)) throw reason
    } else if (check != null) invalidArgumentType('expected', 'of type function or an instance of RegExp', check)
    const info = typeof expected === 'string' ? expected : message
    const text = 'Got unwanted rejection' + (info ? ': ' + info : '.') + '\nActual message: "' + reason?.message + '"'
    throw assertionFailure(reason, check, 'doesNotReject', text, doesNotReject, this?.[optionsKey]?.diff)
  }
}

function comparison(method) {
  const check = function (actual, expected, message) {
    if (arguments.length < 2) missingArguments()
    const options = this?.[optionsKey]
    const strict = method.includes('Strict') || method === 'strictEqual'
    const deep = method.includes('Deep') || method.startsWith('deep')
    const negative = method.startsWith('not')
    let equal
    if (!deep) {
      equal = strict ? Object.is(actual, expected) : actual == expected || Number.isNaN(actual) && Number.isNaN(expected)
    } else if (strict) {
      equal = same(actual, expected, options?.skipPrototype)
    } else {
      equal = compareValues(actual, expected, 'loose')
    }
    if (equal !== negative) return
    const operator = strict || deep ? method : negative ? '!=' : '=='
    throw assertionFailure(actual, expected, operator, message, check, options?.diff)
  }
  Object.defineProperty(check, 'name', { value: method })
  return check
}

class CallTracker {
  #tracked = new WeakMap()
  #records = new Set()

  #record(fn) {
    const record = this.#tracked.get(fn)
    if (record) return record
    throw Object.assign(new TypeError("The argument 'tracked' is not a tracked function. Received " + inspect(fn)), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }

  calls(fn, exact = 1) {
    if (process._exiting) {
      throw Object.assign(new Error('Cannot call function during process exit.'), { code: 'ERR_UNAVAILABLE_DURING_EXIT' })
    }
    if (typeof fn === 'number') {
      exact = fn
      fn = undefined
    }
    if (fn === undefined) fn = Function.prototype
    if (typeof exact !== 'number') invalidArgumentType('expected', 'of type number', exact)
    if (!Number.isInteger(exact) || exact < 1 || exact > 0xffffffff) {
      const range = Number.isInteger(exact) ? '>= 1 && <= 4294967295' : 'an integer'
      throw Object.assign(new RangeError('The value of "expected" is out of range. It must be ' +
        range + '. Received ' + exact), { code: 'ERR_OUT_OF_RANGE' })
    }
    const record = { name: fn.name || 'calls', exact, calls: [], stack: new Error() }
    // 代理转发原函数的原型和属性，注册不读取 length 等可能由访问器提供的字段。
    const tracked = new Proxy(fn, {
      apply(target, thisArg, args) {
        record.calls.push(Object.freeze({ thisArg, arguments: Object.freeze(args.slice()) }))
        return Reflect.apply(target, thisArg, args)
      },
    })
    this.#records.add(record)
    this.#tracked.set(tracked, record)
    return tracked
  }

  getCalls(fn) {
    return Object.freeze(this.#record(fn).calls.slice())
  }

  reset(fn) {
    if (fn !== undefined) this.#record(fn).calls.length = 0
    else for (const record of this.#records) record.calls.length = 0
  }

  report() {
    const errors = []
    for (const { name, exact, calls, stack } of this.#records) {
      if (calls.length !== exact) errors.push({
        message: 'Expected the ' + name + ' function to be executed ' + exact + ' time(s) but was executed ' + calls.length + ' time(s).',
        actual: calls.length, expected: exact, operator: name, stack,
      })
    }
    return errors
  }

  verify() {
    const errors = this.report()
    if (!errors.length) return
    const message = errors.length === 1 ? errors[0].message : 'Functions were not called the expected number of times'
    const failure = new assert.AssertionError({ message })
    errors.forEach((record, index) => {
      for (const field of ['message', 'actual', 'expected', 'operator']) failure[field + ' ' + index] = record[field]
      failure['stack trace ' + index] = record.stack
    })
    failure.diff = 'simple'
    throw failure
  }
}

const methods = { fail, ifError, partialDeepStrictEqual, rejects, doesNotReject }
constructorNames({ Assert, AssertionError, CallTracker, isDeepStrictEqual: same })
for (const name of ['equal', 'notEqual', 'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual', 'strictEqual', 'notStrictEqual']) {
  methods[name] = comparison(name)
}
for (const name of ['match', 'doesNotMatch']) {
  methods[name] = function (value, regexp, message) {
    if (!(regexp instanceof RegExp)) invalidArgumentType('regexp', 'an instance of RegExp', regexp)
    return legacy[name](value, regexp, message)
  }
}
for (const name of ['throws', 'doesNotThrow']) methods[name] = legacy[name]
for (const [name, fn] of Object.entries(methods)) Object.defineProperty(fn, 'name', { value: name })
Object.assign(Assert.prototype, methods, { ok(...args) { return assert.ok(...args) } })
Object.assign(assert, methods, { Assert, CallTracker })
Object.assign(assert.strict, methods, {
  Assert, CallTracker, equal: methods.strictEqual, notEqual: methods.notStrictEqual,
  deepEqual: methods.deepStrictEqual, notDeepEqual: methods.notDeepStrictEqual,
})
export { assert, partial, same }
