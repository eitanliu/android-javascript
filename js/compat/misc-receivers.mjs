// 限定到公开工厂或实例上实际访问的名称。类型资料中的缺席项单列，不登记为调用成功。
function sample(name, module, receiver, groups, run) {
  const id = 'behavior/misc-receiver-' + name
  const prefix = receiver ? module + '.' + receiver + '.' : module + '.'
  const sourceVerificationTypes = {}
  for (const [type, fields] of Object.entries(groups)) {
    for (const key of fields.split(' ')) sourceVerificationTypes[prefix + key] = type
  }
  return {
    id, filename: id + '.cjs', category: 'behavior', mode: 'default', modules: [module],
    apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
    source: 'return await (' + run.toString() + ')(require)',
  }
}

async function replFields(require) {
  const assert = require('node:assert/strict')
  const repl = require('node:repl')
  const { PassThrough } = require('node:stream')
  const input = new PassThrough()
  const output = new PassThrough()
  output.columns = 80
  let written = ''
  output.on('data', chunk => { written += chunk })
  const failure = new Error('invalid input')
  const evaluate = function (code, context, file, done) {
    assert.equal(this, server)
    assert.equal(process.domain, server.eval.domain)
    if (code.trim() === 'bad') return done(failure)
    done(null, context.prefix + code.trim())
  }
  const server = new repl.REPLServer({
    input, output, terminal: true, preview: false, useColors: false, useGlobal: false,
    ignoreUndefined: true, replMode: repl.REPL_MODE_STRICT, eval: evaluate,
    completer: (text, done) => done(null, [['unit'], text]),
    writer: value => 'output=' + value,
  })
  try {
    assert.equal(server.input, input)
    assert.equal(server.inputStream, input)
    assert.equal(server.output, output)
    assert.equal(server.outputStream, output)
    assert.equal(server.terminal, true)
    assert.equal(server.editorMode, false)
    assert.equal(server.ignoreUndefined, true)
    assert.equal(server.useColors, false)
    assert.equal(server.useGlobal, false)
    assert.equal(server.replMode, repl.REPL_MODE_STRICT)
    assert.notEqual(server.context, globalThis)
    server.context.prefix = 'got:'
    const completion = await new Promise((resolve, reject) => {
      server.completer('un', (error, result) => error ? reject(error) : resolve(result))
    })
    assert.deepEqual(completion, [['unit'], 'un'])
    assert.equal(server.writer(12), 'output=12')
    const domain = require('node:domain')
    const outer = domain.create()
    assert.notEqual(server.eval, evaluate)
    assert.ok(server.eval.domain instanceof domain.Domain)
    let direct
    outer.run(() => {
      server.eval('value', server.context, 'memory.cjs', (error, result) => {
        assert.equal(error, null)
        assert.equal(process.domain, server.eval.domain)
        direct = result
      })
      assert.equal(process.domain, outer)
    })
    assert.equal(process.domain, undefined)
    assert.equal(direct, 'got:value')
    let calls = 0
    server.defineCommand('sample', { help: 'record', action() { calls++ } })
    assert.equal(server.commands.sample.help, 'record')
    server.write('.sample\r')
    assert.equal(calls, 1)
    assert.equal(server.last, undefined)
    assert.equal(server.lastError, undefined)
    assert.equal(server.underscoreAssigned, false)
    assert.equal(server.underscoreErrAssigned, false)
    server.write('first')
    assert.equal(server.line, 'first')
    assert.equal(server.cursor, 5)
    server.write(null, { name: 'return' })
    assert.equal(server.line, '')
    assert.equal(server.cursor, 0)
    assert.equal(server.last, 'got:first')
    assert.equal(server.context._, server.last)
    assert.ok(written.includes('output=got:first'))
    server.write('bad\r')
    assert.equal(server.lastError, failure)
    assert.equal(server.context._error, failure)
    server.context._ = 'manual'
    server.context._error = 'handled'
    assert.equal(server.underscoreAssigned, true)
    assert.equal(server.underscoreErrAssigned, true)
    assert.equal(server.last, 'manual')
    assert.equal(server.lastError, 'handled')
    server.write('next\r')
    assert.equal(server.last, 'manual')
  } finally {
    server.close()
    input.destroy()
    output.destroy()
  }
  return 'ok'
}

function recoverable(require) {
  const assert = require('node:assert/strict')
  const { Recoverable } = require('node:repl')
  const error = new SyntaxError('incomplete')
  const value = new Recoverable(error)
  assert.equal(Object.hasOwn(value, 'err'), true)
  assert.equal(value.err, error)
  return 'ok'
}

function channelNames(require) {
  const assert = require('node:assert/strict')
  const api = require('node:diagnostics_channel')
  for (const key of ['receiver-local', Symbol('receiver')]) {
    const channel = api.channel(key)
    assert.ok(channel instanceof api.Channel)
    assert.equal(Object.hasOwn(channel, 'name'), true)
    assert.equal(channel.name, key)
    const seen = []
    const listener = (payload, name) => seen.push([payload, name])
    channel.subscribe(listener)
    try {
      assert.equal(channel.name, key)
      channel.publish('value')
      assert.deepEqual(seen, [['value', key]])
    } finally {
      channel.unsubscribe(listener)
    }
    assert.equal(channel.name, key)
  }
  return 'ok'
}

async function ports(require) {
  const assert = require('node:assert/strict')
  const { MessageChannel, MessagePort } = require('node:worker_threads')
  const { once } = require('node:events')
  const channel = new MessageChannel()
  const { port1, port2 } = channel
  try {
    assert.ok(port1 instanceof MessagePort && port2 instanceof MessagePort)
    assert.notEqual(port1, port2)
    assert.equal(channel.port1, port1)
    assert.equal(channel.port2, port2)
    const first = once(port1, 'message')
    port2.postMessage('local')
    assert.deepEqual(await first, ['local'])
    const second = once(port2, 'message')
    port1.postMessage('reply')
    assert.deepEqual(await second, ['reply'])
  } finally {
    port1.close()
    port2.close()
  }
  return 'ok'
}

// 原生入口是模块级 Console 和控制台方法。new Console() 不创建嵌套构造器或性能分析方法。
function consoleFields(require) {
  const assert = require('node:assert/strict')
  const api = require('node:console')
  const output = new (require('node:stream').PassThrough)()
  try {
    const instance = new api.Console(output)
    instance.log('local')
    assert.equal(output.read().toString(), 'local\n')
    for (const name of ['Console', 'profile', 'profileEnd', 'timeStamp']) {
      assert.equal(typeof api[name], 'function')
      assert.equal(name in instance, false)
    }
  } finally {
    output.destroy()
  }
  return 'ok'
}

// 只有独立交互式命令行才安装 inspect.replDefaults，程序化 REPL 的默认配置由 writer.options 提供。
function inspectSettings(require) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const { PassThrough } = require('node:stream')
  const { REPLServer } = require('node:repl')
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new REPLServer({
    input, output, terminal: false, useColors: false,
    eval(code, context, file, done) { done(null, code) },
  })
  try {
    assert.equal(server.writer.options.colors, false)
    assert.equal(server.writer('text'), "'text'")
    assert.equal('replDefaults' in inspect, false)
  } finally {
    server.close()
    input.destroy()
    output.destroy()
  }
  return 'ok'
}

// MockPropertyContext 是 mock.property() 返回对象的 mock 属性，在 test 和 it 上都没有构造器。
function mockProperties(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test')
  for (const alias of ['test', 'it']) {
    const type = api[alias]
    assert.equal('MockPropertyContext' in type, false)
    const object = { number: 1 }
    const result = type.mock.property(object, 'number', 2)
    try {
      assert.equal(result.mock.constructor.name, 'MockPropertyContext')
      assert.equal(result.number, 2)
      assert.equal(result.mock.accessCount(), 1)
    } finally {
      result.mock.restore()
    }
    assert.equal(object.number, 1)
  }
  return 'ok'
}

export function miscReceiverCases() {
  return [
    sample('repl', 'node:repl', 'REPLServer.prototype', {
      value: 'commands context cursor editorMode ignoreUndefined input last lastError line output replMode terminal ' +
        'underscoreAssigned underscoreErrAssigned useColors useGlobal',
      getter: 'inputStream outputStream', call: 'completer eval writer',
    }, replFields),
    sample('recoverable', 'node:repl', 'Recoverable.prototype', { value: 'err' }, recoverable),
    sample('channel', 'node:diagnostics_channel', 'Channel.prototype', { value: 'name' }, channelNames),
    sample('ports', 'node:worker_threads', 'MessageChannel.prototype', { value: 'port1 port2' }, ports),
    sample('console', 'node:console', 'Console.prototype', { absent: 'Console profile profileEnd timeStamp' }, consoleFields),
    sample('inspect', 'node:util', 'inspect', { absent: 'replDefaults' }, inspectSettings),
    sample('mock', 'node:test', '', { absent: 'test.MockPropertyContext it.MockPropertyContext' }, mockProperties),
  ]
}
