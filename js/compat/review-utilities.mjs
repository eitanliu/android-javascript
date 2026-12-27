// 按调用入口分别执行。同一实现被不同别名引用时，只有实际取用的路径进入对应记录。
function sample(name, modules, types, body, ...args) {
  const apis = Object.keys(types)
  return {
    id: 'behavior/review-' + name, category: 'behavior', filename: 'review/' + name + '.cjs',
    modules, apis, verifiedApis: apis, verificationTypes: types,
    source: 'return await (' + body.toString() + ')(require, ...' + JSON.stringify(args) + ')',
  }
}

const inspectKey = '[Symbol.for("nodejs.util.inspect.custom")]'

function select(module, kind, names) {
  return Object.fromEntries(names.split(' ').map(name => [module + '.' + name, kind]))
}

// 通过真实接收者测试成功返回和断言错误，普通断言允许宽松相等，strict 入口以严格相等为准。
async function assertions(require, module, route) {
  const check = require('node:assert/strict')
  const api = require(module)
  const instance = route === 'Assert.prototype'
  const target = instance ? new api.Assert({ strict: false }) : route ? api[route] : api
  const strict = route === 'strict' || !route && module === 'node:assert/strict'
  const issue = new TypeError('expected')
  function failed(name, args, operator = name) {
    check.throws(() => target[name](...args), { code: 'ERR_ASSERTION', operator })
  }
  if (!instance) {
    check.equal(target(true), undefined)
    check.throws(() => target(false, 'bad'), { code: 'ERR_ASSERTION', operator: '==' })
    check.equal(target.strict(true), undefined)
    check.throws(() => target.strict(false, 'bad'), { code: 'ERR_ASSERTION' })
    const error = new target.AssertionError({ actual: 1, expected: 2, message: 'detail', operator: '==' })
    check.ok(error instanceof api.AssertionError)
    check.equal(error.code, 'ERR_ASSERTION')
    check.equal(error.diff, 'simple')
    check.equal(error.generatedMessage, false)
    check.equal(error.toString(), 'AssertionError [ERR_ASSERTION]: detail')
    const inspect = require('node:util').inspect
    const summary = error[inspect.custom](2, { colors: false }, inspect)
    check.ok(summary.includes('detail') && summary.includes('ERR_ASSERTION'))
    const loose = new target.Assert({ strict: false })
    check.equal(loose.equal(1, '1'), undefined)
    check.throws(() => new target.Assert({ diff: 'bad' }), { code: 'ERR_INVALID_ARG_VALUE' })
    const tracker = new target.CallTracker()
    const receiver = { base: 2 }
    const add = tracker.calls(function add(n) { return this.base + n }, 2)
    check.equal(add.call(receiver, 3), 5)
    const calls = tracker.getCalls(add)
    check.equal(calls[0].thisArg, receiver)
    check.deepEqual(calls[0].arguments, [3])
    check.ok(Object.isFrozen(calls) && Object.isFrozen(calls[0]) && Object.isFrozen(calls[0].arguments))
    const [report] = tracker.report()
    check.deepEqual([report.actual, report.expected, report.operator], [1, 2, 'add'])
    check.throws(() => tracker.verify(), { code: 'ERR_ASSERTION' })
    add.call(receiver, 4)
    check.deepEqual(tracker.report(), [])
    check.equal(tracker.verify(), undefined)
    tracker.reset(add)
    check.deepEqual(tracker.getCalls(add), [])
    check.throws(() => tracker.reset(() => {}), { code: 'ERR_INVALID_ARG_VALUE' })
    check.throws(() => tracker.calls(0), { code: 'ERR_OUT_OF_RANGE' })
  }
  check.equal(target.ok(1), undefined)
  failed('ok', [0, 'no'], '==')
  failed('fail', ['failure'])
  check.throws(() => target.fail(issue), error => error === issue)
  for (const [name, positive, negative, op] of [
    ['equal', [1, strict ? 1 : '1'], [1, strict ? '1' : 2], strict ? 'strictEqual' : '=='],
    ['notEqual', [1, strict ? '1' : 2], [1, strict ? 1 : '1'], strict ? 'notStrictEqual' : '!='],
    ['deepEqual', [{ n: 1 }, { n: strict ? 1 : '1' }], [{ n: 1 }, { n: strict ? '1' : 2 }], strict ? 'deepStrictEqual' : 'deepEqual'],
    ['notDeepEqual', [[1], [strict ? '1' : 2]], [[1], [strict ? 1 : '1']], strict ? 'notDeepStrictEqual' : 'notDeepEqual'],
    ['strictEqual', [NaN, NaN], [0, -0]],
    ['notStrictEqual', [0, -0], [NaN, NaN]],
    ['deepStrictEqual', [new Set([1, 2]), new Set([2, 1])], [[1], ['1']]],
    ['notDeepStrictEqual', [[0], [-0]], [{ n: 1 }, { n: 1 }]],
    ['partialDeepStrictEqual', [{ a: [1, 2, 3], b: 4 }, { a: [1, 3] }], [[1, 2], [2, 1]]],
    ['match', ['abc', /b/], ['abc', /z/]],
    ['doesNotMatch', ['abc', /z/], ['abc', /b/]],
    ['throws', [() => { throw issue }, TypeError], [() => {}]],
    ['doesNotThrow', [() => {}], [() => { throw issue }]],
    ['ifError', [null], [issue]],
  ]) {
    check.equal(target[name](...positive), undefined, name)
    failed(name, negative, op)
  }
  check.throws(() => target.deepStrictEqual(1), { code: 'ERR_MISSING_ARGS' })
  check.throws(() => target.match('bad', 'bad'), { code: 'ERR_INVALID_ARG_TYPE' })
  check.equal(await target.rejects(async () => { throw issue }, TypeError), undefined)
  check.equal(await target.doesNotReject(() => Promise.resolve(1)), undefined)
  await check.rejects(target.rejects(Promise.resolve(1)), { code: 'ERR_ASSERTION', operator: 'rejects' })
  await check.rejects(target.doesNotReject(Promise.reject(issue)), { code: 'ERR_ASSERTION', operator: 'doesNotReject' })
  await check.rejects(target.rejects(() => 42), { code: 'ERR_INVALID_RETURN_VALUE' })
  await check.rejects(target.doesNotReject(42), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!route) {
    check.equal(api.rejects[Symbol.toStringTag], 'AsyncFunction')
    check.equal(api.doesNotReject[Symbol.toStringTag], 'AsyncFunction')
    const Type = api.AssertionError
    check.equal(Type.prototype.name, 'Error')
    check.equal(Type.prototype.message, '')
    check.equal(Type.isError(new Type({ message: 'sample' })), true)
    check.equal(Type.isError(Object.create(Type.prototype)), false)
    check.equal(Type.stackTraceLimit, Error.stackTraceLimit)
    const prepare = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
    let sites
    try {
      Error.prepareStackTrace = (error, entries) => entries
      const target = {}
      Type.captureStackTrace(target)
      sites = target.stack
    } finally {
      if (prepare) Object.defineProperty(Error, 'prepareStackTrace', prepare)
      else delete Error.prepareStackTrace
    }
    check.ok(sites.length > 0)
    check.equal(Type.prepareStackTrace(new Error('sample'), [sites[0]]), 'Error: sample\n    at ' + sites[0])
  }
  return 'ok'
}

function assertionCases() {
  const result = []
  for (const module of ['node:assert', 'node:assert/strict']) {
    for (const route of ['', 'ok', 'strict', 'Assert.prototype']) {
      const prefix = route ? module + '.' + route : module
      const types = {
        ...select(prefix, 'call', 'ok equal notEqual deepEqual notDeepEqual deepStrictEqual notDeepStrictEqual strictEqual notStrictEqual partialDeepStrictEqual match doesNotMatch throws rejects doesNotThrow doesNotReject ifError'),
        [prefix + '.fail']: 'error',
      }
      if (route !== 'Assert.prototype') {
        Object.assign(types, select(prefix, 'constructor', 'Assert AssertionError CallTracker'))
        types[prefix + '.strict'] = 'call'
      }
      if (!route) {
        Object.assign(types, select(prefix + '.AssertionError', 'call', 'captureStackTrace isError prepareStackTrace'))
        Object.assign(types, select(prefix + '.AssertionError', 'value', 'prototype.name prototype.message stackTraceLimit'))
        Object.assign(types, select(prefix + '.CallTracker.prototype', 'call', 'calls getCalls report verify reset'))
        types[prefix + '.AssertionError.prototype.toString'] = 'call'
        types[prefix + '.AssertionError.prototype' + inspectKey] = 'call'
        types[prefix + '.rejects[Symbol.toStringTag]'] = 'value'
        types[prefix + '.doesNotReject[Symbol.toStringTag]'] = 'value'
      }
      const name = module.slice(5).replace('/', '-') + '-' + (route || 'root')
      result.push(sample(name, [module], types, assertions, module, route))
    }
  }
  return result
}

const typedArrays = [
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
  'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
]

async function predicates(require, module, constructors) {
  const assert = require('node:assert/strict')
  const crypto = require('node:crypto')
  const api = module === 'node:util/types' ? require(module) : require(module).types
  const namespace = await import('node:util/types')
  const plain = new ArrayBuffer(8)
  const shared = new SharedArrayBuffer(8)
  const bytes = new Uint8Array(plain)
  const view = new DataView(plain)
  const iterator = new Map([[1, 2]]).entries()
  const generator = function* () { yield 7 }
  const wrapped = Proxy.revocable(new Map(), { get() { throw Error('proxy read') } })
  const key = crypto.createSecretKey(Buffer.alloc(16))
  const webKey = await crypto.webcrypto.subtle.importKey('raw', Buffer.alloc(16), { name: 'AES-GCM' }, false, ['encrypt'])
  const samples = {
    isArgumentsObject: [(function () { return arguments })(1), [1]],
    isArrayBuffer: [plain, shared],
    isAsyncFunction: [async () => true, generator],
    isBigIntObject: [Object(1n), 1n],
    isBooleanObject: [Object(false), false],
    isDate: [new Date(NaN), Object.create(Date.prototype)],
    isGeneratorFunction: [generator, async () => 1],
    isGeneratorObject: [generator(), generator],
    isMap: [new Map(), wrapped.proxy],
    isMapIterator: [iterator, new Set().keys()],
    isModuleNamespaceObject: [namespace, api],
    isNativeError: [new Error('test'), Object.create(Error.prototype)],
    isNumberObject: [Object(3), 3],
    isPromise: [Promise.resolve(7), { then() {}, catch() {} }],
    isProxy: [wrapped.proxy, {}],
    isRegExp: [/a/, Object.create(RegExp.prototype)],
    isSet: [new Set(), new Map()],
    isSetIterator: [new Set().values(), iterator],
    isSharedArrayBuffer: [shared, plain],
    isStringObject: [Object('sample'), 'sample'],
    isSymbolObject: [Object(Symbol.iterator), Symbol.iterator],
    isWeakMap: [new WeakMap(), new WeakSet()],
    isWeakSet: [new WeakSet(), new WeakMap()],
    isAnyArrayBuffer: [shared, bytes],
    isBoxedPrimitive: [Object(false), false],
    isArrayBufferView: [view, plain],
    isDataView: [view, bytes],
    isTypedArray: [bytes, view],
    isKeyObject: [key, webKey],
    isCryptoKey: [webKey, key],
  }
  for (const name of constructors) samples['is' + name] = [new globalThis[name](1), view]
  for (const [name, [yes, no]] of Object.entries(samples)) {
    assert.equal(api[name](yes), true, name)
    assert.equal(api[name](no), false, name)
    assert.equal(api[name]({ [Symbol.toStringTag]: name.slice(2) }), false, name)
  }
  // 无法用公开 JS 接口构造 V8 External。这里只记录真正调用后的反例。
  assert.equal(api.isExternal({ [Symbol.toStringTag]: 'External' }), false)
  assert.equal(api.isExternal(plain), false)
  assert.equal(iterator.next().value[1], 2)
  wrapped.revoke()
  assert.equal(api.isProxy(wrapped.proxy), true)
  return 'ok'
}

function predicateCases() {
  return ['node:util', 'node:util/types'].map(module => {
    const prefix = module === 'node:util' ? module + '.types' : module
    const names = [
      'isArgumentsObject isArrayBuffer isAsyncFunction isBigIntObject isBooleanObject isDate isExternal',
      'isGeneratorFunction isGeneratorObject isMap isMapIterator isModuleNamespaceObject isNativeError',
      'isNumberObject isPromise isProxy isRegExp isSet isSetIterator isSharedArrayBuffer isStringObject',
      'isSymbolObject isWeakMap isWeakSet isAnyArrayBuffer isBoxedPrimitive isArrayBufferView isDataView',
      'isTypedArray isKeyObject isCryptoKey', ...typedArrays.map(name => 'is' + name),
    ]
    const sampleName = module === 'node:util' ? 'util-types' : 'types-direct'
    const item = sample(sampleName, [module], select(prefix, 'call', names.join(' ')), predicates, module, typedArrays)
    item.measurement = { node: 'isExternal 仅反例', android: 'isExternal 仅反例' }
    return item
  })
}

function consoleOutput(require, prototype) {
  const assert = require('node:assert/strict')
  const api = require('node:console')
  const { Console } = api
  const { PassThrough } = require('node:stream')
  const out = new PassThrough()
  const err = new PassThrough()
  let stdout = ''
  let stderr = ''
  out.on('data', bytes => { stdout += bytes.toString() })
  err.on('data', bytes => { stderr += bytes.toString() })
  const receiver = prototype ? new Console({ stdout: out, stderr: err, colorMode: false }) : api
  const methods = prototype ? Console.prototype : api
  const call = (name, ...args) => Reflect.apply(methods[name], receiver, args)
  const previous = [api._stdout, api._stderr]
  try {
    if (!prototype) {
      assert.equal(api[Symbol.toStringTag], 'console')
      assert.equal(Object.prototype.toString.call(api), '[object console]')
      api._stdout = out
      api._stderr = err
    }
    assert.equal(Console[Symbol.hasInstance](receiver), true)
    assert.equal(Console[Symbol.hasInstance]({}), undefined)
    assert.throws(() => Console[Symbol.hasInstance](null), TypeError)
    assert.throws(() => new Console({ stdout: {} }), { code: 'ERR_CONSOLE_WRITABLE_STREAM' })
    for (const name of ['log', 'info', 'debug', 'warn', 'error', 'dirxml']) call(name, '%s-%d', name, 42)
    call('dir', { a: 1 })
    call('assert', true, 'silent')
    call('assert', false, 'bad %d', 3)
    call('group', 'outer')
    call('groupCollapsed', 'inner')
    call('log', 'line\nnext')
    call('groupEnd')
    call('groupEnd')
    call('count', 'entry')
    call('countReset', 'entry')
    call('count', 'entry')
    call('countReset', 'entry')
    assert.equal(stdout, 'log-42\ninfo-42\ndebug-42\ndirxml-42\n{ a: 1 }\nouter\n  inner\n    line\n    next\nentry: 1\nentry: 1\n')
    assert.equal(stderr, 'warn-42\nerror-42\nAssertion failed: bad 3\n')
    call('trace', 'caller')
    assert.ok(stderr.includes('Trace: caller\n'))
    stdout = ''
    call('clear')
    assert.equal(stdout, '')
    call('table', [{ key: 42 }])
    assert.ok(stdout.includes('key') && stdout.includes('42'))
    assert.throws(() => call('table', [], 1), { code: 'ERR_INVALID_ARG_TYPE' })
    stdout = ''
    call('time', 'clock')
    call('timeLog', 'clock', 'tick')
    call('timeEnd', 'clock')
    const lines = stdout.trimEnd().split('\n')
    assert.equal(lines.length, 2)
    assert.ok(lines[0].startsWith('clock: ') && lines[0].endsWith(' tick'))
    assert.ok(lines[1].startsWith('clock: '))
    if (!prototype) {
      // 未连接调试器时仅核验入口、返回值和任务回调，不声称验证了性能采样数据。
      assert.equal(api.profile('local'), undefined)
      assert.equal(api.timeStamp('step'), undefined)
      assert.equal(api.profileEnd('local'), undefined)
      const context = api.context('local')
      assert.equal(context.log('scope'), undefined)
      const task = api.createTask('local')
      assert.equal(task.run(() => 42), 42)
      assert.throws(() => task.run(() => { throw Error('from task') }), /from task/)
      assert.throws(() => api.createTask(''), /non-empty string/)
    }
  } finally {
    if (!prototype) [api._stdout, api._stderr] = previous
    out.destroy()
    err.destroy()
  }
  return 'ok'
}

function consoleCases() {
  const methods = 'log info debug warn error dir time timeEnd timeLog trace assert clear count countReset group groupEnd table dirxml groupCollapsed'
  return [
    sample('console', ['node:console'], {
      'node:console[Symbol.toStringTag]': 'value',
      ...select('node:console', 'call', methods + ' profile profileEnd timeStamp context createTask'),
    }, consoleOutput, false),
    sample('console-instance', ['node:console'], {
      'node:console.Console': 'constructor',
      'node:console.Console[Symbol.hasInstance]': 'call',
      ...select('node:console.Console.prototype', 'call', methods),
    }, consoleOutput, true),
  ]
}

function codecAndMime(require, name) {
  const assert = require('node:assert/strict')
  const api = require(name)
  const encoder = new api.TextEncoder()
  const decoder = new api.TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  assert.equal(encoder.encoding, 'utf-8')
  assert.equal(decoder.encoding, 'utf-8')
  assert.equal(decoder.fatal, true)
  assert.equal(decoder.ignoreBOM, true)
  const dest = new Uint8Array(5)
  assert.deepEqual(encoder.encodeInto('a🙂汉', dest), { read: 3, written: 5 })
  assert.deepEqual(dest, encoder.encode('a🙂'))
  assert.equal(decoder.decode(dest.subarray(0, 3), { stream: true }), 'a')
  assert.equal(decoder.decode(dest.subarray(3)), '🙂')
  assert.throws(() => encoder.encodeInto('x', new Int8Array(1)), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => decoder.decode(Uint8Array.of(255)), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' })
  assert.throws(() => new api.TextDecoder('unknown-encoding'), { code: 'ERR_ENCODING_NOT_SUPPORTED' })
  for (const [item, tag] of [[encoder, 'TextEncoder'], [decoder, 'TextDecoder']]) {
    assert.equal(item[Symbol.toStringTag], tag)
    const custom = api.inspect.custom
    assert.equal(item[custom](-1, {}, api.inspect), item)
    assert.ok(item[custom](1, { colors: false }, api.inspect).includes("encoding: 'utf-8'"))
  }
  const mime = new api.MIMEType('TEXT/Plain; Charset=UTF-8; name="two words"')
  assert.equal(mime.type, 'text')
  assert.equal(mime.subtype, 'plain')
  mime.type = 'Application'
  mime.subtype = 'JSON'
  assert.equal(mime.essence, 'application/json')
  assert.ok(mime.params instanceof api.MIMEParams)
  assert.equal(mime.params.get('CHARSET'), 'UTF-8')
  assert.equal(mime.toString(), 'application/json;charset=UTF-8;name="two words"')
  assert.equal(mime.toJSON(), mime.toString())
  assert.equal(api.MIMEType.parse(mime.toString()).essence, mime.essence)
  assert.equal(api.MIMEType.parse('bad'), null)
  assert.throws(() => api.MIMEType.parse(Symbol()), TypeError)
  assert.throws(() => new api.MIMEType('bad'), { code: 'ERR_INVALID_MIME_SYNTAX' })
  assert.throws(() => { mime.type = 'a b' }, { code: 'ERR_INVALID_MIME_SYNTAX' })
  assert.throws(() => { mime.subtype = '/' }, { code: 'ERR_INVALID_MIME_SYNTAX' })
  const params = new api.MIMEParams()
  params.set('First', 'two words')
  params.set('second', 'two')
  assert.equal(params.has('FIRST'), true)
  assert.equal(params.get('first'), 'two words')
  assert.equal(params.get('absent'), null)
  assert.deepEqual([...params.keys()], ['first', 'second'])
  assert.deepEqual([...params.values()], ['two words', 'two'])
  assert.deepEqual([...params.entries()], [['first', 'two words'], ['second', 'two']])
  assert.deepEqual([...params[Symbol.iterator]()], [...params.entries()])
  assert.equal(params.delete('SECOND'), undefined)
  assert.equal(params.toString(), 'first="two words"')
  assert.equal(params.toJSON(), params.toString())
  assert.throws(() => params.set('wrong key', 'x'), { code: 'ERR_INVALID_MIME_SYNTAX' })
  return 'ok'
}

async function utilities(require, name) {
  const assert = require('node:assert/strict')
  const api = require(name)
  assert.equal(api.types, require('node:util/types'))
  assert.equal(api.isArray([]), true)
  assert.equal(api.isArray({}), false)
  assert.equal(api.inspect.custom, Symbol.for('nodejs.util.inspect.custom'))
  assert.equal(typeof api.inspect.defaultOptions.depth, 'number')
  assert.equal(api.inspect.styles.number, 'yellow')
  assert.deepEqual(api.inspect.colors.yellow, [33, 39])
  assert.equal(api.inspect({ [api.inspect.custom]() { return 'custom' } }), 'custom')
  assert.equal(api.format('%s=%d', 'n', 7), 'n=7')
  assert.equal(api.formatWithOptions({ colors: false }, '%o', { n: 1 }), '{ n: 1 }')
  assert.throws(() => api.formatWithOptions(1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.stripVTControlCharacters(api.styleText('bold', 'value', { validateStream: false })), 'value')
  assert.throws(() => api.styleText('none', null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.toUSVString('a\ud800b'), 'a\ufffdb')
  assert.throws(() => api.toUSVString(Symbol()), TypeError)
  assert.equal(api.getCallSites(1).length, 1)
  assert.throws(() => api.getCallSites(0), { code: 'ERR_OUT_OF_RANGE' })
  assert.equal(api.convertProcessSignalToExitCode('SIGTERM'), 143)
  assert.throws(() => api.convertProcessSignalToExitCode('BAD'), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.equal(api.setTraceSigInt(false), undefined)
  const errors = api.getSystemErrorMap()
  assert.deepEqual(errors.get(-2), ['ENOENT', 'no such file or directory'])
  assert.equal(api.getSystemErrorName(-2), 'ENOENT')
  assert.equal(api.getSystemErrorMessage(-2), 'no such file or directory')
  assert.throws(() => api.getSystemErrorName(1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => api.getSystemErrorMessage('bad'), { code: 'ERR_INVALID_ARG_TYPE' })
  const left = { a: 1, b: 2 }
  assert.equal(api.isDeepStrictEqual(left, { a: 1 }), false)
  assert.equal(api.isDeepStrictEqual(left, { b: 2, a: 1 }), true)
  assert.equal(api.isPartialDeepStrictEqual(left, { a: 1 }), true)
  assert.equal(api.isPartialDeepStrictEqual(left, { a: '1' }), false)
  assert.deepEqual(api.diff('identical', 'identical'), [])
  assert.deepEqual(api.diff('abc', 'ac'), [[0, 'a'], [1, 'b'], [0, 'c']])
  assert.throws(() => api.diff('a', [1]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(api.parseEnv('A=1\nexport B="two words"'), { A: '1', B: 'two words' })
  assert.throws(() => api.parseEnv(null), { code: 'ERR_INVALID_ARG_TYPE' })
  const parsed = api.parseArgs({ args: ['-a'], options: { all: { type: 'boolean', short: 'a' } } })
  assert.equal(parsed.values.all, true)
  assert.throws(() => api.parseArgs({ args: ['--missing'] }), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' })
  function Base() {}
  function Child() {}
  api.inherits(Child, Base)
  assert.ok(new Child() instanceof Base)
  assert.throws(() => api.inherits(null, Base), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.deprecate(value => value, 'review', 'REVIEW_UTIL')(42), 42)
  assert.throws(() => api.deprecate(() => {}, 'bad', 123), { code: 'ERR_INVALID_ARG_TYPE' })
  for (const key of ['debug', 'debuglog']) {
    const output = []
    const log = api[key]('REVIEW_LOCAL', logger => output.push(logger))
    log('test')
    assert.equal(output.length, 1)
    assert.equal(typeof output[0], 'function')
  }
  const controller = api.transferableAbortController()
  assert.equal(api.transferableAbortSignal(controller.signal), controller.signal)
  const resource = {}
  const pending = api.aborted(controller.signal, resource)
  controller.abort()
  assert.equal((await pending).type, 'abort')
  assert.equal(await api.aborted(controller.signal, resource), undefined)
  await assert.rejects(api.aborted(null, resource), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.transferableAbortSignal(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.markPromiseAsHandled(Promise.resolve(1)), undefined)
  assert.throws(() => api.markPromiseAsHandled({}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(api.promisify.custom, Symbol.for('nodejs.util.promisify.custom'))
  const fn = api.promisify((value, done) => done(null, value + 1))
  assert.equal(await fn(41), 42)
  assert.throws(() => api.promisify(false), { code: 'ERR_INVALID_ARG_TYPE' })
  const wrapped = api.callbackify(async function add(n) { return this.base + n })
  assert.equal(wrapped.name, 'addCallbackified')
  assert.equal(wrapped.length, 2)
  assert.throws(() => api.callbackify(1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => wrapped(1), { code: 'ERR_INVALID_ARG_TYPE' })
  const receiver = { base: 40 }
  const [owner, error, value] = await new Promise(resolve => {
    wrapped.call(receiver, 2, function (error, value) { resolve([this, error, value]) })
  })
  assert.equal(owner, receiver)
  assert.equal(error, null)
  assert.equal(value, 42)
  const rejected = await new Promise(resolve => api.callbackify(() => Promise.reject(0))(resolve))
  assert.equal(rejected.code, 'ERR_FALSY_VALUE_REJECTION')
  assert.equal(rejected.reason, 0)
  return 'ok'
}

// 用手动结算 Promise 和 flush 控制并发，不用机器执行速度判断定时器是否按时。
async function scheduling(require, name) {
  const assert = require('node:assert/strict')
  const api = require(name)
  assert.throws(() => api.debounce(null, 1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.debounce(() => {}, -1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => api.throttle(() => {}, 0, 1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => api.throttle(() => {}, 1, 1, { overflow: 'invalid' }), { code: 'ERR_INVALID_ARG_VALUE' })
  const early = api.debounce(function echo(value) {
    assert.equal(this, early)
    return value
  }, 10000, { leading: true, rejectOnCancel: true })
  assert.equal(early.name, 'echo')
  assert.equal(early.length, 1)
  assert.equal(early.unref().ref(), early)
  try {
    const first = early(1)
    const second = early(2)
    const third = early(3)
    assert.equal(early.pending, third)
    assert.equal(early.pendingCount, 1)
    early.flush()
    assert.equal(await first, 1)
    await assert.rejects(second, { name: 'AbortError', code: 'ABORT_ERR' })
    assert.equal(await third, 3)
    assert.equal(early.pending, null)
  } finally {
    early.cancel()
  }
  const controller = new AbortController()
  const delayed = api.debounce(n => n, 10000, { signal: controller.signal })
  const pending = delayed(42)
  controller.abort('stop')
  await assert.rejects(pending, { code: 'ABORT_ERR', cause: 'stop' })
  await assert.rejects(delayed(7), { code: 'ABORT_ERR', cause: 'stop' })
  assert.throws(() => api.throttle(() => 1, 1, 1, { signal: controller.signal }), { code: 'ABORT_ERR' })
  const gate = Promise.withResolvers()
  const throttled = api.throttle(function work(n) {
    assert.equal(this, throttled)
    return n === 1 ? gate.promise : n
  }, 3, 10000, { concurrency: 1, maxPending: 1, strict: true })
  assert.equal(throttled.unref().ref(), throttled)
  assert.equal(throttled.hasImmediateCapacity(), true)
  const one = throttled(1)
  const two = throttled(2)
  assert.equal(throttled.activeCount, 1)
  assert.equal(throttled.pendingCount, 1)
  assert.equal(throttled.pending, two)
  assert.equal(throttled.hasImmediateCapacity(), false)
  await assert.rejects(throttled(3), { code: 'ERR_THROTTLED' })
  gate.resolve(1)
  assert.deepEqual(await Promise.all([one, two]), [1, 2])
  assert.equal(throttled.activeCount, 0)
  assert.equal(throttled.pendingCount, 0)
  const limited = api.throttle(n => n, 1, 10000)
  assert.equal(await limited(1), 1)
  const queued = limited(2)
  limited.cancel('reset')
  await assert.rejects(queued, { name: 'AbortError', cause: 'reset' })
  assert.equal(await limited(3), 3)
  return 'ok'
}

function utilityCases(module) {
  const label = module.slice(5)
  const codec = {
    ...select(module, 'constructor', 'TextEncoder TextDecoder MIMEType MIMEParams'),
    ...select(module + '.TextEncoder.prototype', 'call', 'encode encodeInto'),
    ...select(module + '.TextDecoder.prototype', 'getter', 'encoding fatal ignoreBOM'),
    [module + '.TextEncoder.prototype.encoding']: 'getter',
    [module + '.TextDecoder.prototype.decode']: 'call',
    [module + '.MIMEType.parse']: 'call',
    ...select(module + '.MIMEType.prototype', 'setter', 'type subtype'),
    ...select(module + '.MIMEType.prototype', 'getter', 'essence params'),
    ...select(module + '.MIMEType.prototype', 'call', 'toString toJSON'),
    ...select(module + '.MIMEParams.prototype', 'call', 'delete get has set entries keys values toString toJSON'),
    [module + '.MIMEParams.prototype[Symbol.iterator]']: 'call',
  }
  for (const type of ['TextEncoder', 'TextDecoder']) {
    codec[module + '.' + type + '.prototype' + inspectKey] = 'call'
    codec[module + '.' + type + '.prototype[Symbol.toStringTag]'] = 'value'
  }
  return [
    sample(label + '-schedule', [module], select(module, 'call', 'debounce throttle'), scheduling, module),
    sample(label + '-codec-mime', [module], codec, codecAndMime, module),
    sample(label + '-calls', [module], {
      ...select(module, 'call', 'callbackify convertProcessSignalToExitCode debug debuglog deprecate format styleText formatWithOptions getCallSites getSystemErrorMap getSystemErrorName getSystemErrorMessage inherits inspect isArray isDeepStrictEqual isPartialDeepStrictEqual markPromiseAsHandled promisify stripVTControlCharacters toUSVString transferableAbortSignal transferableAbortController aborted parseEnv parseArgs diff setTraceSigInt'),
      ...select(module, 'value', 'inspect.custom inspect.defaultOptions inspect.colors inspect.styles promisify.custom types'),
    }, utilities, module),
  ]
}

export function utilityReviewCases() {
  return [
    ...assertionCases(), ...predicateCases(), ...consoleCases(),
    ...utilityCases('node:util'), ...utilityCases('node:sys'),
  ]
}
