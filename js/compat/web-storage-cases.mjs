async function storageAccess(require) {
  const assert = require('node:assert/strict')
  const warnings = []
  const observe = event => warnings.push([event.name, event.message])
  process.on('warning', observe)
  try {
    const Storage = globalThis.Storage
    assert.equal(Storage.name, 'Storage')
    assert.equal(Storage.length, 0)
    const illegal = { name: 'Error', code: 'ERR_ILLEGAL_CONSTRUCTOR', message: 'Illegal constructor' }
    assert.throws(() => Storage(), illegal)
    assert.throws(() => new Storage(), illegal)
    const session = globalThis.sessionStorage
    assert.equal(session, globalThis.sessionStorage)
    assert.ok(session instanceof Storage)
    assert.equal(Object.getPrototypeOf(session), Storage.prototype)
    assert.equal(Object.prototype.toString.call(session), '[object Object]')
    assert.equal(session.length, 0)
    for (const key of ['sessionStorage', 'localStorage']) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
      assert.equal(descriptor.enumerable, true)
      assert.equal(descriptor.configurable, true)
      assert.equal(typeof descriptor.get, 'function')
      assert.equal(typeof descriptor.set, 'function')
    }
    for (let i = 0; i < 2; i++) {
      assert.throws(() => globalThis.localStorage, {
        name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE',
        message: "The argument '--localstorage-file' is an invalid localStorage location. Received ''",
      })
    }
    const prototype = Storage.prototype
    const length = Object.getOwnPropertyDescriptor(prototype, 'length')
    assert.equal(length.configurable, false)
    assert.equal(length.set, undefined)
    const methods = ['clear', 'getItem', 'key', 'removeItem', 'setItem']
    assert.deepEqual(Object.keys(prototype), ['length', ...methods])
    for (const receiver of [undefined, null, {}, Object.create(prototype)]) {
      const invalid = { name: 'TypeError', message: 'Illegal invocation' }
      assert.throws(() => length.get.call(receiver), invalid)
      for (const method of methods) assert.throws(() => prototype[method].call(receiver), invalid)
    }
    for (const method of methods) {
      assert.equal(prototype[method].length, 0)
      if (method !== 'clear') assert.throws(() => session[method](), { code: 'ERR_MISSING_ARGS' })
    }
    assert.throws(() => session.setItem('a'), { code: 'ERR_MISSING_ARGS' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(warnings, [['ExperimentalWarning', 'Web Storage is an experimental feature and might change at any time']])
  } finally {
    process.off('warning', observe)
  }
  return 'ok'
}

function storageNames(require) {
  const assert = require('node:assert/strict')
  const s = globalThis.sessionStorage
  assert.equal(s.length, 0)
  assert.equal(s.key(0), null)
  assert.equal(s.absent, undefined)
  assert.equal(s.getItem('absent'), null)
  const names = ['', '\u0100', '中', '10', '2', 'a', 'é']
  for (const key of names.slice().reverse()) assert.equal(s.setItem(key, key), undefined)
  assert.equal(s.length, names.length)
  assert.deepEqual(Object.keys(s), names)
  assert.deepEqual(names.map((_, index) => s.key(index)), names)
  assert.equal(s.key('2'), '中')
  assert.equal(s.key(-1), null)
  assert.equal(s.key(2 ** 32 + 2), '中')
  assert.throws(() => s.key(2n), { name: 'TypeError', message: 'Cannot convert a BigInt value to a number' })
  assert.equal(s[2], '2')
  s[2] = false
  assert.equal(s.getItem('2'), 'false')
  assert.equal(s.length, names.length)
  s.setItem(null, undefined)
  assert.equal(s.null, 'undefined')
  const log = []
  const key = { [Symbol.toPrimitive](hint) { log.push('key-' + hint); return 'custom' } }
  const value = { [Symbol.toPrimitive](hint) { log.push('value-' + hint); return 'A\0B' } }
  s.setItem(key, value)
  assert.deepEqual(log, ['key-string', 'value-string'])
  assert.equal(s.custom, 'A\0B')
  assert.throws(() => s.setItem('custom', Symbol('value')), TypeError)
  assert.equal(s.getItem('custom'), 'A\0B')
  assert.equal(s.removeItem('custom'), undefined)
  assert.equal('custom' in s, false)
  assert.equal(s.clear(), undefined)
  assert.equal(s.length, 0)
  for (const field of ['length', 'setItem', 'constructor', 'toString', '__proto__']) {
    s[field] = 'hidden'
    assert.equal(s.getItem(field), 'hidden')
    assert.equal(Object.hasOwn(s, field), false)
    assert.notEqual(s[field], 'hidden')
  }
  assert.equal(s.length, 5)
  assert.deepEqual(Object.keys(s), [])
  assert.equal(Reflect.ownKeys(s).length, 5)
  assert.equal(delete s.length, true)
  assert.equal(s.getItem('length'), null)
  Object.defineProperty(s, 'field', { value: 7 })
  assert.deepEqual(Object.getOwnPropertyDescriptor(s, 'field'), {
    value: '7', writable: true, enumerable: true, configurable: true,
  })
  const symbol = Symbol('symbol')
  s[symbol] = value
  assert.equal(s[symbol], value)
  assert.equal(s.length, 5)
  s.clear()
  assert.equal(s[symbol], value)
  assert.deepEqual(Reflect.ownKeys(s), [])
  assert.equal(Reflect.preventExtensions(s), false)
  return 'ok'
}

// 只对当前会话的内存存储填满锁版配额，覆盖失败时原值须完整保留。
function storageQuota(require) {
  const assert = require('node:assert/strict')
  const s = globalThis.sessionStorage
  const full = 'x'.repeat(5 * 1024 * 1024 - 1)
  const over = error => error instanceof DOMException && error.name === 'QuotaExceededError' &&
    error.code === 22 && error.message === 'Setting the value exceeded the quota'
  try {
    s.setItem('a', full)
    assert.throws(() => s.setItem('a', full + 'x'), over)
    assert.throws(() => { s.b = '' }, over)
    assert.equal(s.getItem('a'), full)
    assert.equal(s.length, 1)
    s.setItem('a', '')
    s.b = 'recovered'
    assert.equal(s.getItem('b'), 'recovered')
  } finally {
    s.clear()
  }
  return 'ok'
}

// 父子只比较入口和各自会话的键值，不构造 EventSource 或发起请求。
async function workerStorage(require) {
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  const source = `
    const { parentPort } = require('node:worker_threads')
    const warnings = []
    process.on('warning', event => warnings.push([event.name, event.message]))
    const record = [typeof Storage, typeof sessionStorage, typeof EventSource]
    if (typeof sessionStorage !== 'undefined') {
      record.push(sessionStorage.getItem('shared'))
      sessionStorage.setItem('shared', 'worker')
      record.push(sessionStorage.getItem('shared'))
    }
    setImmediate(() => parentPort.postMessage([record, warnings, process.execArgv.includes('--no-warnings')]))
  `
  assert.equal(typeof globalThis.EventSource, 'function')
  const store = globalThis.sessionStorage
  store.setItem('shared', 'parent')
  try {
    for (const [options, expected] of [
      [{}, ['function', 'object', 'function', null, 'worker']],
      [{ execArgv: [] }, ['undefined', 'undefined', 'undefined']],
      [{ execArgv: ['--experimental-eventsource'] }, ['undefined', 'undefined', 'function']],
      [{ execArgv: ['--experimental-webstorage', '--no-warnings'] }, ['function', 'object', 'undefined', null, 'worker']],
    ]) {
      const worker = new Worker(source, { eval: true, ...options })
      const [message, exit] = await Promise.all([once(worker, 'message'), once(worker, 'exit')])
      const warnings = expected[1] === 'object'
        ? [['ExperimentalWarning', 'Web Storage is an experimental feature and might change at any time']] : []
      assert.deepEqual(message, [[expected, warnings, options.execArgv?.includes('--no-warnings') ?? true]])
      assert.deepEqual(exit, [0])
      assert.equal(store.getItem('shared'), 'parent')
    }
  } finally {
    store.removeItem('shared')
  }
  return 'ok'
}

export function webStorageCases() {
  function sample(name, run, sourceVerificationTypes) {
    const id = 'behavior/web-storage-' + name
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: ['--experimental-webstorage'],
      modules: ['global'], apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
      source: 'return await (' + run.toString() + ')(require)',
    }
  }
  return [
    sample('access', storageAccess, {
      'global.Storage': 'error', 'global.sessionStorage': 'getter', 'global.localStorage': 'error',
    }),
    sample('names', storageNames, {
      'global.Storage.prototype.clear': 'call', 'global.Storage.prototype.getItem': 'call',
      'global.Storage.prototype.key': 'call', 'global.Storage.prototype.length': 'getter',
      'global.Storage.prototype.removeItem': 'call', 'global.Storage.prototype.setItem': 'call',
    }),
    sample('quota', storageQuota, {
      'global.Storage.prototype.setItem': 'call', 'global.Storage.prototype.getItem': 'call',
    }),
    {
      ...sample('worker', workerStorage, {
        'global.sessionStorage': 'getter', 'global.Storage.prototype.getItem': 'call',
        'global.Storage.prototype.setItem': 'call',
      }),
      flags: ['--experimental-webstorage', '--experimental-eventsource'],
      mode: 'no-warnings',
      modules: ['global', 'node:worker_threads'],
    },
  ]
}
