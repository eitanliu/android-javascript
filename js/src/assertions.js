import assert from '@jspm/core/nodelibs/assert'

function same(actual, expected) {
  try {
    assert.deepStrictEqual(actual, expected)
    return true
  } catch (error) {
    if (error.code !== 'ERR_ASSERTION') throw error
    return false
  }
}

function partial(actual, expected, ancestors = new Map()) {
  if (Object.is(actual, expected)) return true
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') return false
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false
  if (ancestors.has(expected)) return ancestors.get(expected) === actual
  ancestors.set(expected, actual)
  try {
    if (Array.isArray(expected) || (ArrayBuffer.isView(expected) && !(expected instanceof DataView))) {
      let position = 0
      for (const value of expected) {
        while (position < actual.length && !partial(actual[position], value, ancestors)) position++
        if (position++ >= actual.length) return false
      }
      return true
    }
    if (expected instanceof Set || expected instanceof Map) {
      const remaining = [...actual]
      for (const item of expected) {
        const index = remaining.findIndex(candidate => expected instanceof Map
          ? same(candidate[0], item[0]) && partial(candidate[1], item[1], ancestors)
          : partial(candidate, item, ancestors))
        if (index < 0) return false
        remaining.splice(index, 1)
      }
      return true
    }
    if (Object.prototype.toString.call(expected) !== '[object Object]') return same(actual, expected)
    return Reflect.ownKeys(expected).every(key =>
      !Object.prototype.propertyIsEnumerable.call(expected, key) ||
      (Object.hasOwn(actual, key) && partial(actual[key], expected[key], ancestors)))
  } finally {
    ancestors.delete(expected)
  }
}

function partialDeepStrictEqual(actual, expected, message) {
  if (arguments.length < 2) throw Object.assign(new TypeError('Missing expected value'), { code: 'ERR_MISSING_ARGS' })
  if (partial(actual, expected)) return
  if (message instanceof Error) throw message
  throw new assert.AssertionError({ actual, expected, message, operator: 'partialDeepStrictEqual' })
}

class Assert {
  constructor({ strict = true, skipPrototype = false, diff = 'simple' } = {}) {
    if (!['simple', 'full'].includes(diff)) throw new TypeError('Invalid diff option')
    this.strict = strict
    this.skipPrototype = skipPrototype
  }
}

for (const method of [
  'fail', 'ok', 'equal', 'notEqual', 'deepEqual', 'notDeepEqual', 'deepStrictEqual',
  'notDeepStrictEqual', 'strictEqual', 'notStrictEqual', 'partialDeepStrictEqual', 'throws',
  'rejects', 'doesNotThrow', 'doesNotReject', 'ifError', 'match', 'doesNotMatch',
]) {
  Object.defineProperty(Assert.prototype, method, {
    value(...args) {
      if (this.skipPrototype && /deep.*equal/i.test(method)) {
        for (let i = 0; i < 2; i++) {
          if (Object.prototype.toString.call(args[i]) === '[object Object]') args[i] = { ...args[i] }
        }
      }
      return (this.strict ? assert.strict : assert)[method](...args)
    },
  })
}

class CallTracker {
  #records = new Map()

  calls(fn, exact = 1) {
    if (typeof fn === 'number') {
      exact = fn
      fn = undefined
    }
    fn ??= () => {}
    if (typeof fn !== 'function' || !Number.isInteger(exact) || exact < 0) throw new TypeError('Invalid call tracker')
    const record = { name: fn.name || 'anonymous', exact, calls: [], stack: new Error() }
    function tracked(...args) {
      record.calls.push(Object.freeze({ thisArg: this, arguments: Object.freeze([...args]) }))
      return fn.apply(this, args)
    }
    this.#records.set(tracked, record)
    return tracked
  }

  getCalls(fn) {
    const record = this.#records.get(fn)
    if (!record) throw new TypeError('Not a tracked function')
    return record.calls.slice()
  }

  reset(fn) {
    if (fn !== undefined && !this.#records.has(fn)) throw new TypeError('Not a tracked function')
    for (const [key, record] of this.#records) if (!fn || key === fn) record.calls.length = 0
  }

  report() {
    const errors = []
    for (const { name, exact, calls, stack } of this.#records.values()) {
      if (calls.length !== exact) errors.push({
        message: 'Expected the ' + name + ' function to be executed ' + exact + ' time(s) but was executed ' + calls.length + ' time(s).',
        actual: calls.length, expected: exact, operator: name, stack,
      })
    }
    return errors
  }

  verify() {
    const errors = this.report()
    if (errors.length) throw new assert.AssertionError({ message: errors[0].message, actual: errors, expected: [] })
  }
}

Object.assign(assert, { Assert, CallTracker, partialDeepStrictEqual })
Object.assign(assert.strict, { Assert, CallTracker, partialDeepStrictEqual })
export { assert, partial, same }
