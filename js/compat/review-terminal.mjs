function sample(name, module, verificationTypes, body, options = {}, extra) {
  const apis = Object.keys(verificationTypes)
  const helper = extra ? ', (' + extra.toString() + ')' : ''
  return {
    id: 'behavior/review-' + name, filename: 'review/' + name + '.cjs', category: 'behavior',
    modules: [...new Set([module, ...apis.map(id => id.split('.')[0])])], apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + body.toString() + ')(require, ' + JSON.stringify(options) + helper + ')',
  }
}

function entries(prefix, kind, keys) {
  return Object.fromEntries(keys.split(' ').map(key => [prefix + '.' + key, kind]))
}

function emitterTypes(prefix) {
  return {
    ...entries(prefix, 'call', 'addAbortListener once on getEventListeners getMaxListeners listenerCount setMaxListeners init'),
    ...entries(prefix, 'constructor', 'EventEmitter EventEmitterAsyncResource'),
    ...entries(prefix, 'getter', 'captureRejections defaultMaxListeners'),
    ...entries(prefix, 'value', 'usingDomains captureRejectionSymbol errorMonitor kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
  }
}

function listenerTypes(prefix) {
  return {
    ...entries(prefix, 'call', 'setMaxListeners getMaxListeners listeners rawListeners listenerCount eventNames'),
    ...entries(prefix, 'event', 'emit addListener on prependListener once prependOnceListener removeListener off removeAllListeners'),
  }
}

// 只使用新创建的流和独立事件名。静态方法从被测构造器取得，实例方法直接在该流上调用。
async function emitters(assert, Type, receiver, instance = true) {
  const emitter = new Type.EventEmitter()
  assert.equal(Type.init.call(emitter), undefined)
  const resource = new Type.EventEmitterAsyncResource({ name: 'review' })
  const done = Type.once(resource, 'value')
  resource.emit('value', 12)
  assert.deepEqual(await done, [12])
  resource.emitDestroy()
  assert.equal(typeof Type.usingDomains, 'boolean')
  assert.equal(Type.captureRejections, false)
  assert.equal(Type.captureRejectionSymbol, Symbol.for('nodejs.rejection'))
  assert.equal(typeof Type.errorMonitor, 'symbol')
  assert.equal(typeof Type.kMaxEventTargetListeners, 'symbol')
  assert.equal(typeof Type.kMaxEventTargetListenersWarned, 'symbol')
  assert.notEqual(Type.kMaxEventTargetListeners, Type.kMaxEventTargetListenersWarned)
  assert.equal(Type.defaultMaxListeners, emitter.getMaxListeners())
  Type.setMaxListeners(14, emitter)
  assert.equal(Type.getMaxListeners(emitter), 14)
  assert.throws(() => Type.setMaxListeners(-1, emitter), { code: 'ERR_OUT_OF_RANGE' })
  const controller = new AbortController()
  let count = 0
  const subscription = Type.addAbortListener(controller.signal, () => { count++ })
  controller.abort()
  assert.equal(count, 1)
  subscription[Symbol.dispose]()
  const iterator = Type.on(emitter, 'sample')
  assert.equal(Type.listenerCount(emitter, 'sample'), 1)
  assert.equal(Type.getEventListeners(emitter, 'sample').length, 1)
  emitter.emit('sample', 9)
  assert.deepEqual((await iterator.next()).value, [9])
  await iterator.return()
  assert.equal(Type.listenerCount(emitter, 'sample'), 0)
  if (!instance) return
  const seen = []
  const first = () => seen.push('first')
  const middle = () => seen.push('middle')
  const last = () => seen.push('last')
  assert.equal(receiver.setMaxListeners(16), receiver)
  assert.equal(receiver.getMaxListeners(), 16)
  assert.equal(receiver.addListener('unit', middle), receiver)
  receiver.on('unit', last)
  receiver.prependListener('unit', first)
  receiver.once('unit', () => seen.push('tail'))
  receiver.prependOnceListener('unit', () => seen.push('head'))
  assert.equal(receiver.listenerCount('unit'), 5)
  assert.equal(receiver.listeners('unit')[1], first)
  assert.equal(receiver.rawListeners('unit')[0].listener, receiver.listeners('unit')[0])
  assert.ok(receiver.eventNames().includes('unit'))
  assert.equal(receiver.emit('unit'), true)
  assert.deepEqual(seen, ['head', 'first', 'middle', 'last', 'tail'])
  receiver.removeListener('unit', first)
  receiver.off('unit', last)
  assert.deepEqual(receiver.listeners('unit'), [middle])
  receiver.removeAllListeners('unit')
  assert.equal(receiver.emit('unit'), false)
}

async function lines(require, { module }, events) {
  const assert = require('node:assert/strict')
  const api = require(module)
  const { PassThrough } = require('node:stream')
  const repl = module === 'node:repl'
  const promises = module === 'node:readline/promises'
  const Type = repl ? api.REPLServer : api.Interface
  const input = new PassThrough()
  const output = new PassThrough()
  output.columns = 80
  let text = ''
  output.on('data', bytes => { text += bytes.toString() })
  const options = {
    input, output, terminal: true, preview: false, prompt: 'unit> ',
    eval(code, context, file, callback) { callback(null, code.trim()) },
  }
  const stream = new Type(options)
  try {
    await events(assert, Type, stream)
    assert.equal(stream.columns, 80)
    stream.setupHistoryManager({ history: ['previous'], size: 3 })
    assert.deepEqual(stream.history, ['previous'])
    assert.equal(stream.historySize, 3)
    stream.setPrompt('go> ')
    assert.equal(stream.getPrompt(), 'go> ')
    stream.prompt()
    assert.ok(text.includes('go> '))
    assert.equal(stream.pause(), stream)
    assert.equal(stream.resume(), stream)
    stream.write('abc')
    assert.deepEqual(stream.getCursorPos(), { cols: 7, rows: 0 })
    stream.clearLine()
    assert.equal(stream.line, '')
    const answer = promises ? stream.question('value? ') : new Promise(resolve => stream.question('value? ', resolve))
    input.write('first\r')
    assert.equal(await answer, 'first')
    const iterator = stream[Symbol.asyncIterator]()
    const line = iterator.next()
    input.write('second\r')
    assert.equal((await line).value, 'second')
    if (repl) {
      stream.setupHistory({ history: ['kept'], size: 5 })
      assert.equal(stream.history[0], 'kept')
      const before = stream.context
      const created = stream.createContext()
      assert.notEqual(created, before)
      stream.resetContext()
      assert.notEqual(stream.context, before)
      stream.clearBufferedCommand()
      stream.defineCommand('check', value => { text += 'called<' + value + '>' })
      input.write('.check item\r')
      assert.ok(text.includes('called<item>'))
      stream.displayPrompt()
      const list = await new Promise((resolve, reject) => stream.complete('.chec', (error, result) => error ? reject(error) : resolve(result)))
      assert.deepEqual(list, [['check'], 'chec'])
      const editor = await new Promise((resolve, reject) => {
        const complete = stream.completeOnEditorMode((error, result) => error ? reject(error) : resolve(result))
        complete(null, [['alpha', 'alphabet'], 'al'])
      })
      assert.deepEqual(editor, [['alpha'], 'al'])
    }
    const close = Type.once(stream, 'close')
    stream[Symbol.dispose]()
    await close
    assert.equal(stream.closed, true)
    assert.throws(() => stream.write('late'), { code: 'ERR_USE_AFTER_CLOSE' })
    await iterator.return()
  } finally {
    stream.close()
    input.destroy()
    output.destroy()
  }
  const opened = repl ? api.start({ ...options, input: new PassThrough(), output: new PassThrough(), terminal: false })
    : api.createInterface({ input: new PassThrough() })
  assert.ok(opened instanceof Type)
  const closed = Type.once(opened, 'close')
  opened.close()
  await closed
  opened.input.destroy()
  opened.output?.destroy()
  return 'ok'
}

function lineCases() {
  return ['node:readline', 'node:readline/promises', 'node:repl'].map(module => {
    const repl = module === 'node:repl'
    const Type = module + (repl ? '.REPLServer' : '.Interface')
    const proto = Type + '.prototype'
    return sample(module.slice(5).replace('/', '-'), module, {
      [module + (repl ? '.start' : '.createInterface')]: 'call',
      [Type]: 'constructor',
      ...emitterTypes(Type), ...listenerTypes(proto),
      [proto + '.columns']: 'getter',
      [proto + '[Symbol.asyncIterator]']: 'call',
      [proto + '[Symbol.dispose]']: 'call',
      ...entries(proto, 'call', 'question setPrompt getPrompt setupHistoryManager prompt close pause resume write clearLine getCursorPos'),
      ...(repl ? entries(proto, 'call', 'setupHistory clearBufferedCommand createContext resetContext displayPrompt complete completeOnEditorMode defineCommand') : {}),
    }, lines, { module }, emitters)
  })
}

async function cursor(require, { promises }) {
  const assert = require('node:assert/strict')
  const { PassThrough } = require('node:stream')
  const api = require('node:readline')
  const stream = new PassThrough()
  const data = []
  stream.on('data', chunk => data.push(chunk.toString()))
  try {
    if (promises) {
      const actions = require('node:readline/promises')
      assert.equal(api.promises, actions)
      const batch = new actions.Readline(stream)
      assert.throws(() => batch.clearLine(8), { code: 'ERR_OUT_OF_RANGE' })
      assert.equal(batch.clearLine(0).rollback(), batch)
      batch.cursorTo(1, 2).moveCursor(-1, 2).clearLine(1).clearScreenDown()
      assert.equal(data.length, 0)
      await batch.commit()
    } else {
      api.cursorTo(stream, 1, 2)
      api.moveCursor(stream, -1, 2)
      api.clearLine(stream, 1)
      api.clearScreenDown(stream)
      assert.throws(() => api.cursorTo(stream, undefined, 1), { code: 'ERR_INVALID_CURSOR_POS' })
      const keys = []
      api.emitKeypressEvents(stream)
      stream.on('keypress', (value, key) => keys.push([key.name, key.ctrl, key.shift]))
      stream.write('A\x1b[1;5C')
      assert.deepEqual(keys, [['a', false, true], ['right', true, false]])
      data.pop()
    }
    assert.equal(data.join(''), '\x1b[3;2H\x1b[1D\x1b[2B\x1b[0K\x1b[0J')
  } finally {
    stream.destroy()
  }
  return 'ok'
}

function replValues(require) {
  const assert = require('node:assert/strict')
  const api = require('node:repl')
  assert.equal(api.REPL_MODE_STRICT.description, 'repl-strict')
  assert.equal(api.REPL_MODE_SLOPPY.description, 'repl-sloppy')
  assert.equal(api.isValidSyntax('value ='), false)
  assert.equal(api.isValidSyntax('({a: 1})'), true)
  assert.equal(api.writer({ answer: 42 }), '{ answer: 42 }')
  assert.equal(typeof api.writer.options.depth, 'number')
  assert.ok(api.builtinModules.includes('path'))
  const Type = api.Recoverable
  const syntax = new SyntaxError('continue')
  const failure = new Type(syntax)
  assert.equal(failure.err, syntax)
  assert.equal(Type.isError(failure), false)
  assert.equal(Type.isError(syntax), true)
  assert.ok(failure instanceof SyntaxError)
  assert.deepEqual(Reflect.ownKeys(failure), ['err'])
  assert.equal(Type.prototype.name, 'SyntaxError')
  assert.equal(Type.prototype.message, '')
  assert.equal(failure.toString(), 'SyntaxError')
  assert.equal(Type.stackTraceLimit, Error.stackTraceLimit)
  const prepare = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  let frames
  try {
    Error.prepareStackTrace = (error, sites) => sites
    Type.captureStackTrace(failure)
    frames = failure.stack
  } finally {
    if (prepare) Object.defineProperty(Error, 'prepareStackTrace', prepare)
    else delete Error.prepareStackTrace
  }
  assert.ok(frames.length > 0)
  assert.equal(Type.prepareStackTrace(failure, [frames[0]]), 'SyntaxError\n    at ' + frames[0])
  return 'ok'
}

// 在 run() 指定的临时 CommonJS 入口内注册，不对当前仓库做测试发现。
function registerTests(require, route) {
  const root = require('node:test')
  const api = route ? root[route] : root
  const log = globalThis.registration
  api.before(() => log.push('before'))
  api.after(() => log.push('after'))
  api.beforeEach(t => log.push('before:' + t.name))
  api.afterEach(t => log.push('after:' + t.name))
  api.assert.register('checkAnswer', value => { if (value !== 42) throw Error('bad answer') })
  api.snapshot.setDefaultSnapshotSerializers([String])
  api.test('basic', t => {
    t.assert.strictEqual(api.getTestContext(), t)
    const invoke = api.mock.fn(() => 42)
    t.assert.checkAnswer(invoke())
    t.assert.equal(invoke.mock.callCount(), 1)
  })
  api.it('alias', () => log.push('alias'))
  api.skip('skipped', () => { throw Error('unexpected callback') })
  api.todo('pending', () => log.push('pending'))
  api.expectFailure('expected', () => { throw Error('expected failure') })
  for (const key of ['describe', 'suite']) {
    api[key](key, () => api.it(key + '-nested', () => {}))
    if (route) continue
    api[key].skip(key + '-skip', () => {})
    api[key].todo(key + '-todo', () => api.it(key + '-inherited', () => {}))
    api[key].expectFailure(key + '-failure', () => { throw Error('expected suite failure') })
  }
}

function registerOnly(require) {
  const test = require('node:test')
  test('outside', () => { throw Error('not selected') })
  test.only('one', () => {})
  test.test.only('two', () => {})
  test.it.only('three', () => {})
  test.describe.only('four', () => test('nested-four', () => {}))
  test.suite.only('five', () => test('nested-five', () => {}))
}

async function runTests(require, { route, only }) {
  const root = require('node:test')
  const api = route ? root[route] : root
  const assert = require('node:assert/strict')
  const options = { files: ['review.cjs'], isolation: 'none', only }
  assert.throws(() => api.run({ ...options, only: 'invalid' }), { code: 'ERR_INVALID_ARG_TYPE' })
  const results = new Map()
  const log = globalThis.registration = []
  let summary
  try {
    for await (const { type, data } of api.run(options)) {
      if (type === 'test:fail') throw data.details.error
      if (type === 'test:pass') results.set(data.name, data)
      if (type === 'test:summary') summary = data
    }
  } finally {
    delete globalThis.registration
  }
  assert.equal(summary.success, true)
  if (only) {
    assert.deepEqual([...results.keys()], ['one', 'two', 'three', 'nested-four', 'four', 'nested-five', 'five'])
  } else {
    assert.equal(log[0], 'before')
    assert.equal(log.at(-1), 'after')
    assert.ok(log.includes('before:basic') && log.includes('after:basic'))
    assert.ok(log.includes('alias') && log.includes('pending'))
    assert.ok(results.get('skipped').skip)
    assert.ok(results.get('expected').expectFailure)
    assert.ok(results.get('pending').todo)
    for (const key of ['describe', 'suite']) {
      assert.ok(results.has(key + '-nested'))
      if (route) continue
      assert.ok(results.get(key + '-skip').skip)
      assert.ok(results.get(key + '-failure').expectFailure)
      assert.ok(results.get(key + '-inherited').todo)
    }
    assert.equal(summary.counts.todo, route ? 1 : 3)
  }
  return 'ok'
}

function testCases() {
  return ['', 'it', 'test', 'only'].map(name => {
    const only = name === 'only'
    const route = only ? '' : name
    const prefix = 'node:test' + (route ? '.' + route : '')
    const types = only ? entries(prefix, 'call', 'only it.only test.only describe.only suite.only') : {
      ...entries(prefix, 'call', 'test it getTestContext run skip todo expectFailure before after beforeEach afterEach describe suite'),
      ...entries(prefix, 'getter', 'assert mock snapshot'),
    }
    if (!name) {
      for (const key of ['describe', 'suite']) {
        Object.assign(types, entries(prefix + '.' + key, 'call', 'skip todo expectFailure'))
      }
    }
    const item = sample('test-' + (name || 'root'), 'node:test', types, runTests, { route, only })
    const source = '(' + (only ? registerOnly : registerTests).toString() + ')(require, ' + JSON.stringify(route) + ')'
    item.fixtures = [{ path: 'review.cjs', base64: Buffer.from(source).toString('base64') }]
    item.mode = 'memory'
    return item
  })
}

async function reporters(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test/reporters')
  const data = { name: 'sample', nesting: 0, testNumber: 1, details: { duration_ms: 3, type: 'test' } }
  const events = [{ type: 'test:start', data }, { type: 'test:pass', data }]
  async function text(source) {
    let result = ''
    for await (const chunk of source) result += chunk
    return result
  }
  assert.equal(await text(api.dot(events)), '.\n')
  assert.ok((await text(api.tap(events))).includes('ok 1 - sample\n'))
  assert.ok((await text(api.junit(events))).includes('<testcase name="sample" time="0.003000"'))
  const stream = api.spec()
  for (const event of events) stream.write(event)
  stream.end()
  assert.ok((await text(stream)).includes('sample (3ms)'))
  const coverage = new api.lcov()
  coverage.end({ type: 'test:coverage', data: { summary: { files: [], workingDirectory: '/test' } } })
  assert.equal(await text(coverage), 'TN:\n')
  return 'ok'
}

// 由两种终端构造器分别创建内存流和 Web 流，不读取任何标准输入输出。
async function ttyTools(require, { kind }, events) {
  const assert = require('node:assert/strict')
  const Type = require('node:tty')[kind]
  await events(assert, Type, null, false)
  const old = Type.getDefaultHighWaterMark(true)
  try {
    Type.setDefaultHighWaterMark(true, 7)
    assert.equal(Type.getDefaultHighWaterMark(true), 7)
  } finally {
    Type.setDefaultHighWaterMark(true, old)
  }
  const source = new Type.Readable({ read() { this.push('ab'); this.push(null) } })
  const state = new Type.ReadableState({ objectMode: true, highWaterMark: 4 }, source)
  assert.equal(state.highWaterMark, 4)
  const output = []
  const sink = new Type.Writable({ write(bytes, encoding, done) { output.push(bytes); done() } })
  const upper = new Type.Transform({ transform(bytes, encoding, done) { done(null, String(bytes).toUpperCase()) } })
  const transform = Type.compose(upper, new Type.PassThrough())
  assert.equal(Type.isReadable(source), true)
  assert.equal(Type.isWritable(sink), true)
  assert.equal(Type.isDisturbed(source), false)
  const finished = new Promise((resolve, reject) => Type.finished(sink, error => error ? reject(error) : resolve()))
  await new Promise((resolve, reject) => Type.pipeline(source, transform, sink, error => error ? reject(error) : resolve()))
  await finished
  assert.equal(Buffer.concat(output).toString(), 'AB')
  assert.equal(Type.isDisturbed(source), true)
  const wrapped = new Type.Stream()
  const input = Type.wrap(wrapped)
  wrapped.emit('data', 1)
  wrapped.emit('end')
  assert.deepEqual(await input.toArray(), [1])
  assert.deepEqual(await Type.from([1, 2]).toArray(), [1, 2])
  const [a, b] = Type.duplexPair()
  const incoming = Type.once(b, 'data')
  a.write('exchange')
  assert.equal(String((await incoming)[0]), 'exchange')
  a.destroy()
  b.destroy()
  const echo = new Type.Duplex({
    read() {},
    write(data, encoding, done) { this.push(data); done() },
    final(done) { this.push(null); done() },
  })
  const roundTrip = Type.fromWeb(Type.toWeb(echo))
  const read = Type.once(roundTrip, 'data')
  roundTrip.end('loop')
  assert.equal(String((await read)[0]), 'loop')
  await Type.promises.finished(roundTrip)
  const controller = new AbortController()
  const channel = new Type.PassThrough()
  const aborted = Type.once(channel, 'error')
  assert.equal(Type.addAbortSignal(controller.signal, channel), channel)
  controller.abort()
  assert.equal((await aborted)[0].code, 'ABORT_ERR')
  assert.equal(Type.isErrored(channel), true)
  const broken = new Type.PassThrough()
  const failure = Type.once(broken, 'error')
  const reason = Error('done')
  Type.destroy(broken, reason)
  assert.equal((await failure)[0], reason)
  assert.equal(Type.isDestroyed(broken), true)
  return 'ok'
}

function ttyCases() {
  return ['ReadStream', 'WriteStream'].map(kind => {
    const prefix = 'node:tty.' + kind
    return sample('tty-tools-' + kind, 'node:tty', {
      ...emitterTypes(prefix),
      ...entries(prefix, 'constructor', 'ReadableState Stream Readable Writable Duplex Transform PassThrough'),
      ...entries(prefix, 'call', 'fromWeb toWeb from wrap isDestroyed isDisturbed isErrored isReadable isWritable duplexPair pipeline addAbortSignal finished destroy compose setDefaultHighWaterMark getDefaultHighWaterMark'),
      [prefix + '.promises']: 'getter',
    }, ttyTools, { kind }, emitters)
  })
}

async function ttyStream(require, { input }, events) {
  const tty = require('node:tty')
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { PassThrough, Stream } = require('node:stream')
  const master = Number(process.env.TEST_PTY_MASTER ?? 65536)
  const slave = Number(process.env.TEST_PTY_SLAVE ?? 65537)
  assert.ok(tty.isatty(master) && tty.isatty(slave))
  const reader = new tty.ReadStream(slave)
  const writer = new tty.WriteStream(master)
  const stream = input ? reader : writer
  const peer = input ? writer : reader
  try {
    await events(assert, input ? tty.ReadStream : tty.WriteStream, stream)
    assert.equal(reader.setRawMode('io'), reader)
    assert.equal(stream.pending, false)
    assert.equal(stream.bufferSize, 0)
    assert.equal(stream.readyState, 'open')
    assert.equal(stream.allowHalfOpen, false)
    assert.equal(stream.connecting, false)
    assert.equal(Object.hasOwn(stream, 'timeout'), false)
    for (const key of ['asIndexedPairs', 'autoSelectFamilyAttemptedAddresses', 'writableAborted']) {
      assert.equal(key in stream, false, key)
    }
    assert.equal(stream.setTimeout(3000), stream)
    assert.equal(stream.timeout, 3000)
    assert.equal(stream.setTimeout(0), stream)
    assert.equal(stream.timeout, 0)
    assert.equal(stream.setNoDelay(), stream)
    assert.equal(stream.setKeepAlive(true), stream)
    assert.equal(stream.setTypeOfService(20), stream)
    assert.equal(stream.getTypeOfService(), 20)
    assert.equal(stream.unref().ref(), stream)
    assert.deepEqual(stream.address(), {})
    for (const key of ['remoteAddress', 'remoteFamily', 'remotePort', 'localAddress', 'localPort', 'localFamily']) {
      assert.equal(stream[key], undefined)
    }
    assert.throws(() => stream.connect(), { code: 'ERR_MISSING_ARGS' })
    assert.throws(() => stream.resetAndDestroy(), { code: 'ERR_INVALID_HANDLE_TYPE' })
    assert.throws(() => stream[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
    assert.equal(stream.writable, true)
    assert.equal(stream.readable, true)
    assert.equal(stream.readableHighWaterMark, 0)
    assert.ok(stream.writableHighWaterMark > 0)
    assert.equal(stream.writableBuffer.length, 0)
    assert.equal(stream.readableBuffer.length, 0)
    assert.equal(stream.readableLength, 0)
    assert.equal(stream.writableLength, 0)
    assert.equal(stream.readableFlowing, null)
    assert.equal(stream.errored, null)
    for (const key of ['writableObjectMode', 'writableFinished', 'writableEnded', 'writableNeedDrain', 'readableDidRead',
      'readableAborted', 'readableObjectMode', 'readableEnded', 'destroyed', 'closed']) assert.equal(stream[key], false, key)
    stream.setDefaultEncoding('utf8')
    stream.cork()
    const received = once(peer, 'readable')
    const written = new Promise((resolve, reject) => stream.write('x', error => error ? reject(error) : resolve()))
    assert.equal(stream.writableCorked, 1)
    assert.equal(stream.writableLength, 1)
    stream.uncork()
    await Promise.all([received, written])
    assert.equal(String(peer.read(1)), 'x')
    assert.equal(stream.bytesWritten, 1)
    const inbound = once(stream, 'readable')
    peer.write('y')
    await inbound
    assert.equal(stream.pause(), stream)
    assert.equal(stream.isPaused(), true)
    assert.equal(String(stream.read(1)), 'y')
    assert.equal(stream.bytesRead, 1)
    assert.equal(stream.resume(), stream)
    stream.pause()
    if (!input) {
      assert.equal(writer.isTTY, true)
      assert.deepEqual(writer.getWindowSize(), [80, 24])
      assert.equal(writer.getColorDepth({ TERM: 'xterm-256color' }), 8)
      assert.equal(writer.hasColors(256, { TERM: 'xterm-256color' }), true)
      for (const [method, args, expected] of [
        ['cursorTo', [1, 2], '\x1b[3;2H'], ['moveCursor', [-2, 0], '\x1b[2D'],
        ['clearLine', [0], '\x1b[2K'], ['clearScreenDown', [], '\x1b[0J'],
      ]) {
        const ready = once(reader, 'readable')
        writer[method](...args)
        await ready
        assert.equal(String(reader.read(expected.length)), expected)
      }
    }
    const sink = new PassThrough()
    assert.equal(stream.pipe(sink), sink)
    assert.equal(stream.unpipe(sink), stream)
    sink.destroy()
    stream.pause()
    stream.setEncoding('utf8')
    assert.equal(stream.readableEncoding, 'utf8')
    stream.push(Buffer.from('b'))
    stream.unshift(Buffer.from('a'))
    assert.equal(stream.read(2), 'ab')
    const source = new Stream()
    assert.equal(stream.wrap(source), stream)
    source.emit('data', Buffer.from('sample'))
    source.emit('end')
    const result = await stream.map(value => String(value).toUpperCase()).toArray()
    assert.deepEqual(result, ['SAMPLE'])
    assert.deepEqual(await stream.toArray(), [])
    assert.deepEqual(await stream.drop(1).toArray(), [])
    assert.deepEqual(await stream.take(1).toArray(), [])
    assert.deepEqual(await stream.filter(Boolean).toArray(), [])
    assert.deepEqual(await stream.flatMap(value => [value]).toArray(), [])
    assert.equal(await stream.every(Boolean), true)
    assert.equal(await stream.some(Boolean), false)
    assert.equal(await stream.find(Boolean), undefined)
    assert.equal(await stream.reduce((n, value) => n + value, 42), 42)
    assert.equal(await stream.forEach(() => assert.fail('unexpected input')), undefined)
    assert.equal((await stream.iterator().next()).done, true)
    assert.equal((await stream[Symbol.asyncIterator]().next()).done, true)
    assert.throws(() => stream.compose(new PassThrough()), /must be readable/)
    stream.end()
    stream.destroySoon()
    await stream[Symbol.asyncDispose]()
    stream.destroy()
    assert.equal(stream.destroyed, true)
    assert.equal(stream[Symbol.for('nodejs.rejection')](new Error('late')), undefined)
  } finally {
    reader.destroy()
    writer.destroy()
  }
  return 'ok'
}

function terminalCases() {
  return [true, false].map(input => {
    const prefix = 'node:tty.' + (input ? 'ReadStream' : 'WriteStream')
    const proto = prefix + '.prototype'
    const types = {
      [prefix]: 'constructor',
      'node:tty.isatty': 'call',
      ...listenerTypes(proto),
      ...entries(proto, 'call', 'setTimeout setNoDelay setKeepAlive setTypeOfService getTypeOfService address end pause resume read destroySoon ref unref write cork uncork setDefaultEncoding destroy push unshift isPaused setEncoding pipe unpipe wrap iterator drop filter flatMap map take every forEach reduce toArray some find'),
      ...entries(proto, 'getter', 'pending readyState bufferSize bytesRead remoteAddress remoteFamily remotePort localAddress localPort localFamily bytesWritten writable writableHighWaterMark writableObjectMode writableBuffer writableLength writableFinished writableCorked writableEnded writableNeedDrain destroyed readable readableDidRead readableAborted readableHighWaterMark readableBuffer readableFlowing readableLength readableObjectMode readableEncoding errored closed readableEnded'),
      ...entries(proto, 'error', 'connect resetAndDestroy compose'),
      [proto + '[Symbol.for("nodejs.rejection")]']: 'call',
      [proto + '[Symbol.asyncDispose]']: 'call',
      [proto + '[Symbol.asyncIterator]']: 'call',
      [proto + '[Symbol.for("Stream.toAsyncStreamable")]']: 'error',
    }
    if (input) types[proto + '.setRawMode'] = 'call'
    else {
      types[proto + '.isTTY'] = 'value'
      Object.assign(types, entries(proto, 'call', 'getColorDepth hasColors cursorTo moveCursor clearLine clearScreenDown getWindowSize'))
    }
    const item = sample(input ? 'tty-input' : 'tty-output', 'node:tty', types, ttyStream, { input }, emitters)
    item.sourceVerificationTypes = {
      ...entries(proto, 'value', 'allowHalfOpen connecting timeout'),
      ...entries(proto, 'absent', 'asIndexedPairs autoSelectFamilyAttemptedAddresses writableAborted'),
    }
    item.apis = [...item.apis, ...Object.keys(item.sourceVerificationTypes)]
    item.mode = 'pty'
    return item
  })
}

export function terminalReviewCases() {
  return [
    ...lineCases(), ...testCases(), ...ttyCases(), ...terminalCases(),
    sample('test-reporters', 'node:test/reporters', {
      ...entries('node:test/reporters', 'call', 'dot tap junit spec'),
      'node:test/reporters.lcov': 'constructor',
    }, reporters),
    sample('readline-keys', 'node:readline', {
      ...entries('node:readline', 'call', 'clearLine clearScreenDown cursorTo moveCursor emitKeypressEvents'),
    }, cursor),
    sample('readline-batch', 'node:readline/promises', {
      'node:readline.promises': 'value',
      'node:readline/promises.Readline': 'constructor',
      ...entries('node:readline/promises.Readline.prototype', 'call', 'cursorTo moveCursor clearLine clearScreenDown commit rollback'),
    }, cursor, { promises: true }),
    sample('repl-values', 'node:repl', {
      'node:repl.Recoverable': 'constructor',
      ...entries('node:repl', 'call', 'writer isValidSyntax Recoverable.captureStackTrace Recoverable.prepareStackTrace Recoverable.isError Recoverable.prototype.toString'),
      'node:repl.builtinModules': 'getter',
      ...entries('node:repl', 'value', 'writer.options REPL_MODE_SLOPPY REPL_MODE_STRICT Recoverable.stackTraceLimit Recoverable.prototype.name Recoverable.prototype.message'),
    }, replValues),
  ]
}
