import { inspect } from 'node-inspect-extracted'
import { MockTimers } from './mock-timers'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { assertionFailure } from './assert-details'
import { same } from './assertions'

function invalidValue(name, reason, value) {
  const kind = name.includes('.') ? 'property' : 'argument'
  const message = "The " + kind + " '" + name + "' " + reason + '. Received ' + inspect(value)
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
}

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function checkObject(name, value) {
  if (!isObject(value) || Array.isArray(value)) invalidArgumentType(name, 'of type object', value)
}

function checkKey(name, value) {
  if (typeof value !== 'string' && typeof value !== 'symbol') {
    invalidArgumentType(name, 'one of type string or symbol', value)
  }
}

function checkFunction(name, value) {
  if (typeof value !== 'function') invalidArgumentType(name, 'of type function', value)
}

function checkIndex(name, value, minimum) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (Number.isSafeInteger(value) && value >= minimum) return
  const range = Number.isInteger(value) ? '>= ' + minimum + ' && <= ' + Number.MAX_SAFE_INTEGER : 'an integer'
  const message = 'The value of "' + name + '" is out of range. It must be ' + range + '. Received ' + inspect(value)
  throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
}

function checkTimes(times) {
  if (times !== Infinity) checkIndex('options.times', times, 1)
}

function readMock(context) {
  return (target, key, receiver) => key === 'mock' ? context : Reflect.get(target, key, receiver)
}

function emptyFunction() {
  return Object.defineProperty(function () {}, 'name', { value: 'original' })
}

const functions = new WeakMap()

function mockContext(fn) {
  const context = fn?.mock
  if (!functions.has(context)) invalidArgumentType('fn', 'mock function', fn)
  return context
}

function checkCall(context, number, args, start) {
  const calls = context.calls
  if (calls.length < number) {
    const message = 'Expected mock function to have been called at least ' + number +
      ' times, but it was called ' + calls.length + ' times'
    throw assertionFailure(calls.length, number, 'nthCalledWith', message, start)
  }
  const actual = calls[number - 1].arguments
  if (!same(actual, args)) {
    const message = 'Expected call ' + number + ' of mock function to have been called with:'
    throw assertionFailure(actual, args, 'deepStrictEqual', message, start)
  }
}

export const mockAssertions = {
  called(fn, message) {
    if (mockContext(fn).callCount()) return
    throw assertionFailure(0, undefined, 'called',
      message ?? 'Expected mock function to have been called', mockAssertions.called)
  },
  callCount(fn, times, message) {
    checkIndex('times', times, 0)
    const actual = mockContext(fn).callCount()
    if (actual === times) return
    message ??= 'Expected mock function to have been called ' + times + ' times, but it was called ' + actual + ' times'
    throw assertionFailure(actual, times, 'callCount', message, mockAssertions.callCount)
  },
  lastCalledWith(fn, ...args) {
    const context = mockContext(fn)
    const count = context.callCount()
    if (!count) {
      throw assertionFailure(0, undefined, 'lastCalledWith',
        'Expected mock function to have been called', mockAssertions.lastCalledWith)
    }
    checkCall(context, count, args, mockAssertions.lastCalledWith)
  },
  nthCalledWith(fn, n, ...args) {
    checkIndex('n', n, 1)
    checkCall(mockContext(fn), n, args, mockAssertions.nthCalledWith)
  },
}

class MockFunctionContext {
  constructor(implementation, restore, times) {
    functions.set(this, { implementation, restore, times, calls: [], once: new Map() })
  }

  get calls() { return functions.get(this).calls.slice() }
  callCount() { return functions.get(this).calls.length }

  mockImplementation(implementation) {
    checkFunction('implementation', implementation)
    functions.get(this).implementation = implementation
  }

  mockImplementationOnce(implementation, onCall) {
    checkFunction('implementation', implementation)
    const { calls, once } = functions.get(this)
    const index = onCall ?? calls.length
    checkIndex('onCall', index, calls.length)
    once.set(index, implementation)
  }

  restore() {
    const state = functions.get(this)
    const { object, name, descriptor, original } = state.restore
    if (descriptor) Object.defineProperty(object, name, descriptor)
    else state.implementation = original
  }

  resetCalls() { functions.get(this).calls.length = 0 }
}

function invoke(context, receiver, args, target, newTarget) {
  const { calls, once, times, implementation } = functions.get(context)
  const index = calls.length
  const next = once.get(index) ?? implementation
  once.delete(index)
  if (index + 1 === times) context.restore()
  let error
  let result
  try {
    result = target ? Reflect.construct(next, args, newTarget) : Reflect.apply(next, receiver, args)
    return result
  } catch (thrown) {
    error = thrown
    throw thrown
  } finally {
    calls.push({
      __proto__: null, arguments: args, error, result,
      stack: new Error(), target, this: target ? result : receiver,
    })
  }
}

class MockPropertyContext {
  #accesses = []
  #once = new Map()
  #object
  #name
  #descriptor
  #value

  constructor(object, name, value) {
    this.#object = object
    this.#name = name
    this.#value = value
    const descriptor = Object.getOwnPropertyDescriptor(object, name)
    if (!descriptor) invalidValue('propertyName', 'is not a property of the object', name)
    this.#descriptor = descriptor
    Object.defineProperty(object, name, {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: () => this.#record('get', this.#value),
      set: this.mockImplementation.bind(this),
    })
  }

  get accesses() { return this.#accesses.slice() }
  accessCount() { return this.#accesses.length }

  #record(type, value) {
    const index = this.#accesses.length
    if (this.#once.has(index)) {
      value = this.#once.get(index)
      this.#once.delete(index)
    }
    this.#accesses.push({ __proto__: null, type, value, stack: new Error() })
    return value
  }

  mockImplementation(value) {
    if (!this.#descriptor.writable) invalidValue('propertyName', 'cannot be set', this.#name)
    this.#value = this.#record('set', value)
  }

  mockImplementationOnce(value, onAccess) {
    const index = onAccess ?? this.#accesses.length
    checkIndex('onAccess', index, this.#accesses.length)
    this.#once.set(index, value)
  }

  resetAccesses() { this.#accesses.length = 0 }

  restore() {
    Object.defineProperty(this.#object, this.#name, this.#descriptor)
  }
}

function accessor(tracker, key, object, name, implementation, options) {
  if (isObject(implementation)) {
    options = implementation
    implementation = undefined
  } else checkObject('options', options)
  const enabled = options[key] === undefined ? true : options[key]
  if (enabled === false) invalidValue('options.' + key, 'cannot be false', enabled)
  return tracker.method(object, name, implementation, { ...options, [key]: enabled })
}

class MockModuleContext {
  #restore
  constructor(restore) {
    checkFunction('restore', restore)
    this.#restore = restore
  }
  restore() {
    this.#restore()
  }
}

export let installModuleTracker

// 每一组测试持有独立追踪器。restoreAll 保留已注册替身，reset 才释放引用。
export class MockTracker {
  #restores = []
  #timers

  static {
    // 仅在会话创建时安装。未启用的环境中，原型不应出现 module 属性。
    installModuleTracker = register => {
      const api = {
        module(specifier, options = {}) {
          const restores = this.#restores
          if (typeof specifier !== 'string' && !(specifier instanceof URL)) {
            invalidArgumentType('specifier', 'of type string or an instance of URL', specifier)
          }
          checkObject('options', options)
          const { cache = false } = options
          if (typeof cache !== 'boolean') invalidArgumentType('options.cache', 'of type boolean', cache)
          let values
          if ('exports' in options) {
            for (const key of ['defaultExport', 'namedExports']) {
              if (key in options) invalidValue('options.exports', "cannot be used with 'options." + key + "'", options.exports)
            }
            const exports = options.exports
            checkObject('options.exports', exports)
            values = Object.fromEntries(Object.entries(exports))
          } else {
            if (options.namedExports !== undefined) checkObject('options.namedExports', options.namedExports)
            values = Object.fromEntries(Object.entries(options.namedExports ?? {}))
            if ('defaultExport' in options) values.default = options.defaultExport
          }
          const restore = register(String(specifier), values, cache)
          restores.push(restore)
          return new MockModuleContext(restore)
        },
      }
      Object.defineProperty(MockTracker.prototype, 'module', { configurable: true, writable: true, value: api.module })
    }
  }

  get timers() {
    return this.#timers ??= new MockTimers()
  }

  #track(implementation, restore, times) {
    const context = new MockFunctionContext(implementation, restore, times)
    this.#restores.push(context.restore.bind(context))
    // 复用原函数作为代理目标，保留 name、length、原型和可构造性。
    return new Proxy(restore.original, {
      get: readMock(context),
      apply: (_, receiver, args) => invoke(context, receiver, args),
      construct: (target, args, newTarget) => invoke(context, undefined, args, target, newTarget),
    })
  }

  fn(original = emptyFunction(), implementation = original, options = {}) {
    if (isObject(original)) {
      options = original
      original = emptyFunction()
      implementation = original
    } else if (isObject(implementation)) {
      options = implementation
      implementation = original
    }
    checkFunction('original', original)
    checkFunction('implementation', implementation)
    checkObject('options', options)
    const { times = Infinity } = options
    checkTimes(times)
    return this.#track(implementation, { original }, times)
  }

  method(object, name, implementation = undefined, options = {}) {
    checkKey('methodName', name)
    if (typeof object !== 'function') checkObject('object', object)
    if (isObject(implementation)) {
      options = implementation
      implementation = undefined
    }
    if (implementation !== undefined) checkFunction('implementation', implementation)
    checkObject('options', options)
    const { getter = false, setter = false, times = Infinity } = options
    if (typeof getter !== 'boolean') invalidArgumentType('options.getter', 'of type boolean', getter)
    if (typeof setter !== 'boolean') invalidArgumentType('options.setter', 'of type boolean', setter)
    checkTimes(times)
    if (getter && setter) invalidValue('options.setter', "cannot be used with 'options.getter'", setter)
    let descriptor
    for (let owner = object; owner && !descriptor; owner = Object.getPrototypeOf(owner)) {
      descriptor = Object.getOwnPropertyDescriptor(owner, name)
    }
    const field = getter ? 'get' : setter ? 'set' : 'value'
    const original = descriptor?.[field]
    if (typeof original !== 'function') invalidValue('methodName', 'must be a method', original)
    const proxy = this.#track(implementation ?? original, { original, object, name, descriptor }, times)
    Object.defineProperty(object, name, { ...descriptor, [field]: proxy })
    return proxy
  }

  getter(object, name, implementation = undefined, options = {}) {
    return accessor(this, 'getter', object, name, implementation, options)
  }

  setter(object, name, implementation = undefined, options = {}) {
    return accessor(this, 'setter', object, name, implementation, options)
  }

  property(object, name, value) {
    checkObject('object', object)
    checkKey('propertyName', name)
    const context = new MockPropertyContext(object, name, arguments.length > 2 ? value : object[name])
    this.#restores.push(context.restore.bind(context))
    return new Proxy(object, { get: readMock(context) })
  }

  reset() {
    this.restoreAll()
    this.#timers?.reset()
    this.#restores.length = 0
  }

  restoreAll() {
    for (const restore of this.#restores) restore()
  }
}

constructorNames({ MockTracker, MockFunctionContext, MockPropertyContext, MockModuleContext })
