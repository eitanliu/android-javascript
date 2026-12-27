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
    ...entries(prefix, 'value', 'usingDomains captureRejectionSymbol captureRejections errorMonitor defaultMaxListeners kMaxEventTargetListeners kMaxEventTargetListenersWarned'),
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

export function terminalReviewCases() {
  return [
    ...lineCases(),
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
      ...entries('node:repl', 'value', 'writer.options REPL_MODE_SLOPPY REPL_MODE_STRICT builtinModules Recoverable.stackTraceLimit Recoverable.prototype.name Recoverable.prototype.message'),
    }, replValues),
  ]
}
