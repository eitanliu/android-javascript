// 不申请宿主身份、资源或系统命令权限。每条脚本独立执行，仅比较自身可观察的状态和约束。
function paths(kind, names) {
  return Object.fromEntries(names.split(' ').map(name => ['node:process.' + name, kind]))
}

function sample(name, run, verificationTypes, options = {}) {
  const id = 'behavior/review-process-' + name
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:process'],
    apis, verifiedApis: apis, verificationTypes,
    source: typeof run === 'string' ? run : 'return await (' + run.toString() + ')(require)',
    ...options,
  }
}

function identity(require) {
  const assert = require('node:assert/strict')
  const proc = require('node:process')
  assert.equal(proc, process)
  assert.equal(proc[Symbol.toStringTag], 'process')
  assert.equal(Object.prototype.toString.call(proc), '[object process]')
  assert.equal(proc.platform, require('node:os').platform())
  assert.equal(proc.arch, proc.config.variables.target_arch)
  assert.equal(Object.isFrozen(proc.config), true)
  assert.equal(Object.isFrozen(proc.config.variables), true)
  assert.ok(Array.isArray(proc.config.target_defaults.include_dirs))
  assert.ok(Array.isArray(proc.config.target_defaults.libraries))
  assert.ok(proc.title.length > 0)
  assert.ok(proc.argv0.length > 0)
  assert.equal(proc.argv[0], proc.execPath)
  assert.equal(require('node:path').isAbsolute(proc.execPath), true)
  assert.equal(require('node:path').isAbsolute(proc.cwd()), true)
  assert.ok(Number.isInteger(proc.pid) && proc.pid > 0)
  assert.ok(Number.isInteger(proc.ppid) && proc.ppid >= 0)
  // 信号 0 只检查当前脚本的逻辑进程，不投递信号。
  assert.equal(proc.kill(proc.pid, 0), true)
  if (proc.platform === 'android') {
    assert.equal(proc.ppid, 0)
    assert.equal(proc.version, '')
    assert.equal(proc.versions.node, undefined)
    assert.equal(proc.release.name, 'android-javascript')
  } else {
    assert.equal(proc.release.name, 'node')
    assert.equal(proc.version, 'v' + proc.versions.node)
    assert.match(proc.version, /^v24\./)
  }
  assert.equal(Reflect.set(proc.release, 'name', 'other'), false)
  const flags = proc.allowedNodeEnvironmentFlags
  assert.ok(flags instanceof Set)
  assert.ok(Object.isFrozen(flags))
  const invalid = '--unknown-review-option'
  assert.equal(flags.has(invalid), false)
  assert.equal(flags.add(invalid), flags)
  assert.equal(flags.has(invalid), false)
  for (const key of ['--warnings', '--no-warnings', 'no-warnings', '--no_warnings', 'no_warnings', '--no-warnings=1']) {
    assert.equal(flags.has(key), true, key)
  }
  for (const key of ['no-warnings=1', '-no-warnings', '--eval', 123, Symbol('flag')]) {
    assert.equal(flags.has(key), false)
  }
  assert.equal(flags.constructor.name, 'NodeEnvironmentFlagsSet')
  assert.equal(Object.isFrozen(Object.getPrototypeOf(flags)), true)
  assert.equal(flags.keys, flags.values)
  assert.equal(flags[Symbol.iterator], flags.values)
  const entries = [...flags]
  assert.equal(flags.delete('--no-warnings'), false)
  flags.clear()
  assert.deepEqual([...flags], entries)
  const observed = []
  flags.forEach((value, key, set) => {
    assert.equal(set, flags)
    assert.equal(value, key)
    observed.push(value)
  })
  // 原生的 forEach 遍历完整的选项及别名表，迭代器对同名别名去重。
  assert.equal(observed.length, flags.size)
  assert.deepEqual([...new Set(observed)], entries)
  if (proc.platform === 'android') {
    const supported = ['throw-deprecation', 'deprecation', 'trace-warnings', 'warnings', 'trace-deprecation']
      .flatMap(name => ['--' + name, '--no-' + name])
    assert.deepEqual(entries, supported)
    assert.equal(flags.size, supported.length)
  }
  const original = proc.debugPort
  try {
    proc.debugPort = 0
    assert.equal(proc.debugPort, 0)
    proc.debugPort = 9230
    assert.equal(proc.debugPort, 9230)
    for (const value of [1023, 65536]) {
      assert.throws(() => { proc.debugPort = value }, {
        code: 'ERR_OUT_OF_RANGE', message: 'process.debugPort must be 0 or in range 1024 to 65535',
      })
      assert.equal(proc.debugPort, 9230)
    }
  } finally {
    proc.debugPort = original
  }
  return 'ok'
}

function features(require) {
  const assert = require('node:assert/strict')
  const { features } = require('node:process')
  assert.equal(features, process.features)
  for (const key of [
    'inspector', 'debug', 'uv', 'ipv6', 'tls_alpn', 'tls_sni', 'tls_ocsp', 'tls',
    'openssl_is_boringssl', 'cached_builtins', 'require_module', 'quic',
  ]) assert.equal(typeof features[key], 'boolean', key)
  assert.equal(features.ipv6, true)
  assert.equal(features.tls, true)
  assert.equal(features.tls_sni, true)
  assert.equal(features.require_module, true)
  assert.equal(features.typescript, 'strip')
  assert.equal(features.uv, process.platform !== 'android')
  assert.equal(features.inspector, process.platform !== 'android')
  if (features.openssl_is_boringssl) assert.equal(features.tls, true)
  return 'ok'
}

function modules(require) {
  const assert = require('node:assert/strict')
  const api = require('node:process')
  const loaded = api.moduleLoadList
  assert.ok(Array.isArray(loaded))
  const query = api.getBuiltinModule('node:querystring')
  assert.equal(query.parse('foo=ok').foo, 'ok')
  assert.equal(api.getBuiltinModule('querystring'), query)
  assert.equal(require('node:querystring'), query)
  assert.equal(loaded, api.moduleLoadList)
  assert.equal(loaded.filter(entry => entry === 'NativeModule querystring').length, 1)
  assert.equal(api.getBuiltinModule('absent-package'), undefined)
  assert.throws(() => api.getBuiltinModule(1), {
    code: 'ERR_INVALID_ARG_TYPE', message: 'The "id" argument must be of type string. Received type number (1)',
  })
  const util = api.binding('util')
  assert.equal(util.isMap(new Map()), true)
  assert.equal(util.isMap({}), false)
  assert.throws(() => api.binding('not-a-binding'), /No such module/)
  const previous = api.sourceMapsEnabled
  try {
    for (const enabled of [true, false]) {
      assert.equal(api.setSourceMapsEnabled(enabled), undefined)
      assert.equal(api.sourceMapsEnabled, enabled)
      assert.equal(require('node:module').getSourceMapsSupport().enabled, enabled)
    }
    assert.throws(() => api.setSourceMapsEnabled('yes'), { code: 'ERR_INVALID_ARG_TYPE' })
  } finally {
    api.setSourceMapsEnabled(previous)
  }
  return 'ok'
}

async function events(require) {
  const assert = require('node:assert/strict')
  const api = require('node:process')
  const key = Symbol('local')
  const trace = []
  const head = () => trace.push('head')
  const first = () => trace.push('first')
  const main = () => trace.push('main')
  const tail = () => trace.push('tail')
  const max = api.getMaxListeners()
  try {
    assert.equal(api.setMaxListeners(12), api)
    assert.equal(api.getMaxListeners(), 12)
    assert.equal(api.on(key, main), api)
    assert.equal(api.addListener(key, tail), api)
    assert.equal(api.prependListener(key, head), api)
    assert.equal(api.prependOnceListener(key, first), api)
    assert.ok(api.eventNames().includes(key))
    assert.equal(api.listenerCount(key), 4)
    assert.deepEqual(api.listeners(key), [first, head, main, tail])
    assert.equal(api.rawListeners(key)[0].listener, first)
    assert.equal(api.emit(key), true)
    assert.deepEqual(trace, ['first', 'head', 'main', 'tail'])
    api.removeListener(key, tail)
    api.off(key, main)
    assert.deepEqual(api.listeners(key), [head])
    assert.equal(api.removeAllListeners(key), api)
    assert.equal(api.emit(key), false)
  } finally {
    api.removeAllListeners(key)
    api.setMaxListeners(max)
  }
  assert.equal(api.domain, null)
  const owner = require('node:domain').create()
  assert.equal(owner.run(() => api.domain), owner)
  assert.equal(api.domain, undefined)
  const timer = setTimeout(() => {}, 1000)
  try {
    api.unref(timer)
    assert.equal(timer.hasRef(), false)
    api.ref(timer)
    assert.equal(timer.hasRef(), true)
  } finally {
    clearTimeout(timer)
  }
  for (const name of ['ref', 'unref']) {
    const sym = Symbol.for('nodejs.' + name)
    const calls = []
    const object = { [name]() { calls.push(this) }, [sym]: false }
    assert.equal(api[name](object), undefined)
    assert.deepEqual(calls, [object])
    object[sym] = function () { calls.push(this === object ? name : 'receiver') }
    object[sym].call = () => assert.fail('overridden call')
    assert.equal(api[name](object), undefined)
    assert.deepEqual(calls, [object, name])
  }
  return 'ok'
}

function settings(require) {
  const assert = require('node:assert/strict')
  const proc = require('node:process')
  const key = 'JS_COMPAT_PROCESS_LOCAL_ENTRY'
  assert.equal(key in proc.env, false)
  proc.env[key] = 42
  assert.equal(proc.env[key], '42')
  assert.throws(() => Object.defineProperty(proc.env, key, { get: () => 1 }), {
    code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY',
  })
  Object.defineProperty(proc.env, key, { value: '临时', enumerable: true, configurable: true, writable: true })
  assert.equal(proc.env[key], '临时')
  delete proc.env[key]
  assert.equal(key in proc.env, false)
  const original = proc.exitCode
  try {
    proc.exitCode = '9'
    assert.equal(proc.exitCode, 9)
    proc.exitCode = 2147483648
    assert.equal(proc.exitCode, -2147483648)
    proc.exitCode = null
    assert.equal(proc.exitCode, undefined)
    assert.throws(() => { proc.exitCode = false }, {
      code: 'ERR_INVALID_ARG_TYPE', message: 'The "code" argument must be of type number. Received type boolean (false)',
    })
    assert.throws(() => { proc.exitCode = 1.5 }, {
      code: 'ERR_OUT_OF_RANGE', message: 'The value of "code" is out of range. It must be an integer. Received 1.5',
    })
    assert.throws(() => { proc.exitCode = 2 ** 53 }, {
      code: 'ERR_OUT_OF_RANGE', message: 'The value of "code" is out of range. It must be >= -9007199254740991 && <= 9007199254740991. Received 9_007_199_254_740_992',
    })
    assert.equal(proc.exitCode, undefined)
  } finally {
    proc.exitCode = original
  }
  return 'ok'
}

async function streamsAndTime(require) {
  const assert = require('node:assert/strict')
  const { Readable, Writable } = require('node:stream')
  assert.ok(process.stdin instanceof Readable)
  assert.ok(process.stdout instanceof Writable)
  assert.ok(process.stderr instanceof Writable)
  assert.equal(process.openStdin(), process.stdin)
  process.stdin.pause()
  for (const stream of [process.stdout, process.stderr]) {
    await new Promise((resolve, reject) => stream.write('', error => error ? reject(error) : resolve()))
  }
  const before = process.uptime()
  const start = process.hrtime()
  const nanos = process.hrtime.bigint()
  assert.equal(typeof nanos, 'bigint')
  assert.ok(Number.isFinite(before) && before >= 0)
  await new Promise(resolve => setTimeout(resolve, 2))
  assert.ok(process.hrtime.bigint() >= nanos)
  assert.ok(process.uptime() >= before)
  const [seconds, fraction] = process.hrtime(start)
  assert.ok(Number.isInteger(seconds) && seconds >= 0)
  assert.ok(Number.isInteger(fraction) && fraction >= 0 && fraction < 1e9)
  assert.throws(() => process.hrtime([]), { code: 'ERR_OUT_OF_RANGE' })
  return 'ok'
}

function housekeeping(require) {
  const assert = require('node:assert/strict')
  const proc = require('node:process')
  const finalizers = proc.finalization
  assert.equal(finalizers, proc.finalization)
  for (const [method, event] of [['register', 'exit'], ['registerBeforeExit', 'beforeExit']]) {
    const count = proc.listenerCount(event)
    assert.throws(() => finalizers[method](null, () => {}), {
      code: 'ERR_INVALID_ARG_TYPE', message: 'The "obj" argument must be of type object. Received null',
    })
    const entry = {}
    const fail = () => assert.fail('removed registration')
    const first = finalizers[method](entry, fail)
    const second = finalizers[method](entry, fail)
    assert.equal(proc.listenerCount(event), count + 1)
    assert.equal(typeof first, 'function')
    assert.equal(first.name, 'unregister')
    assert.equal(first.length, 0)
    assert.equal(first(), undefined)
    first()
    assert.equal(proc.listenerCount(event), count + 1)
    finalizers.unregister(entry)
    assert.equal(proc.listenerCount(event), count)
    assert.equal(second(), undefined)
    const another = finalizers[method](entry, fail)
    first()
    assert.equal(proc.listenerCount(event), count + 1)
    another()
    assert.equal(proc.listenerCount(event), count)
  }
  const report = proc.report
  const { excludeEnv, excludeNetwork } = report
  try {
    report.excludeEnv = true
    report.excludeNetwork = true
    const sample = report.getReport(new Error('local check'))
    assert.equal(sample.header.processId, proc.pid)
    assert.equal(sample.header.arch, proc.arch)
    assert.equal(sample.header.platform, proc.platform)
    assert.equal(sample.header.cwd, proc.cwd())
    assert.equal(sample.javascriptStack.message, 'Error: local check')
    assert.equal(Object.hasOwn(sample, 'environmentVariables'), false)
    assert.equal(Object.hasOwn(sample.header, 'networkInterfaces'), false)
  } finally {
    report.excludeEnv = excludeEnv
    report.excludeNetwork = excludeNetwork
  }
  return 'ok'
}

export function processReviewCases() {
  const tests = [
    sample('identity', identity, {
      ...paths('value', 'version versions release release.name arch platform config title argv argv0 execPath pid ppid'),
      ...paths('call', 'cwd kill'),
      ...paths('getter', 'allowedNodeEnvironmentFlags'),
      ...paths('setter', 'debugPort'),
      'node:process[Symbol.toStringTag]': 'value',
    }, {
      verifiedBranches: { 'node:process.kill': 'self-pid-signal-zero' },
      measurement: { node: '当前 Node 进程及发行信息', android: '会话逻辑进程、虚拟目录和默认 Android 发行标识' },
    }),
    sample('features', features, {
      ...paths('value', 'features features.inspector features.debug features.uv features.ipv6 features.tls_alpn ' +
        'features.tls_sni features.tls_ocsp features.tls features.openssl_is_boringssl'),
      ...paths('getter', 'features.cached_builtins features.require_module features.quic features.typescript'),
    }),
    sample('modules', modules, {
      ...paths('call', 'getBuiltinModule binding setSourceMapsEnabled'),
      ...paths('value', 'moduleLoadList'),
      ...paths('getter', 'sourceMapsEnabled'),
    }, { verifiedBranches: { 'node:process.binding': 'util.isMap' } }),
    sample('events', events, {
      ...paths('call', 'ref unref setMaxListeners getMaxListeners removeListener off removeAllListeners listeners rawListeners listenerCount eventNames'),
      ...paths('event', 'emit addListener on prependListener prependOnceListener'),
      'node:process.domain': 'value',
    }),
    sample('settings', settings, { 'node:process.env': 'value', 'node:process.exitCode': 'setter' }),
    sample('stdio-time', streamsAndTime, {
      ...paths('call', 'openStdin hrtime hrtime.bigint uptime'),
      ...paths('getter', 'stdin stdout stderr'),
    }),
    sample('housekeeping', housekeeping, paths('getter', 'finalization report'), {
      verifiedBranches: {
        'node:process.finalization': 'register/registerBeforeExit/unregister',
        'node:process.report': 'getReport',
      },
    }),
  ]
  // 每端只结束该测试自己的临时进程或独立会话。不得用模拟 exit 事件代替真实退出。
  for (const method of ['exit', 'reallyExit']) {
    const source = 'process.' + method + '(0)\nthrow Error("Unexpected return from exit")'
    tests.push(sample(method, source, paths('call', method), { expectedExit: 0 }))
  }
  return tests
}
