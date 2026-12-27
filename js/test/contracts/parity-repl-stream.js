const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { Interface } = require('node:readline')
const repl = require('node:repl')

// 仅用内存流测试输入输出，显式共享当前会话，退出后恢复下划线绑定。
const saved = ['_', '_error'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
function open(options) {
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', chunk => { text += chunk.toString() })
  const server = repl.start({ input, output, terminal: false, useGlobal: true, prompt: 'js> ', ...options })
  const exit = new Promise(resolve => server.once('exit', resolve))
  const complete = line => new Promise((resolve, reject) => {
    server.complete(line, (error, value) => error ? reject(error) : resolve(value))
  })
  return { input, output, server, exit, complete, text: () => text }
}

assert.equal(repl.isValidSyntax('const n ='), false)
assert.equal(repl.isValidSyntax('await 3'), true)
assert.equal(repl.isValidSyntax('{ foo: 1, bar: 2 }'), true)
assert.equal(repl.writer('hello'), "'hello'")
assert.equal(repl.writer({ x: 1 }), '{ x: 1 }')
const issue = new SyntaxError('unfinished')
const recoverable = new repl.Recoverable(issue)
assert.ok(recoverable instanceof SyntaxError)
assert.equal(recoverable.err, issue)
try {
  const seen = []
  const custom = open({
    ignoreUndefined: true,
    eval(code, context, filename, callback) {
      seen.push([code, context === globalThis, /^REPL\d+$/.test(filename)])
      if (code === 'wait\n') callback(recoverable)
      else if (code === 'skip\n') callback(null, undefined)
      else if (code === 'later\n') queueMicrotask(() => callback(null, 'done'))
      else callback(null, code.trim().replace('\n', ':'))
    },
    writer: value => '<' + value + '>',
  })
  const { server, input, output } = custom
  for (const field of ['last', 'lastError']) {
    assert.equal(Object.hasOwn(server, field), true)
    assert.equal(server[field], undefined)
  }
  assert.ok(server instanceof Interface)
  assert.ok(server instanceof repl.REPLServer)
  assert.equal(server.context, globalThis)
  assert.equal(server.input, input)
  assert.equal(server.output, output)
  assert.equal(server.getPrompt(), 'js> ')
  assert.equal(custom.text(), 'js> ')
  server.setupHistory({ history: ['previous'], size: 8 })
  assert.deepEqual(server.history, ['previous'])
  assert.equal(server.historySize, 8)
  let reset
  server.once('reset', value => { reset = value })
  server.resetContext()
  assert.equal(reset, globalThis)
  server.defineCommand('ping', {
    help: 'Echo a local value',
    action(value) {
      this.output.write('ping=' + value + '\n')
      this.displayPrompt()
    },
  })
  assert.throws(() => server.defineCommand('bad', {}), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(await custom.complete('.pin'), [['ping'], 'pin'])
  input.write('wait\n')
  assert.equal(server.getPrompt(), '| ')
  input.write('answer\nskip\n.ping  item  \n')
  assert.equal(custom.text(), 'js> | <wait:answer>\njs> js> ping=item\njs> ')
  assert.deepEqual(seen, [['wait\n', true, true], ['wait\nanswer\n', true, true], ['skip\n', true, true]])
  server.setPrompt('> ')
  input.write('later\n')
  await Promise.resolve()
  assert.ok(custom.text().endsWith('<done>\n> '))
  assert.equal(server.last, 'done')
  input.write('.exit\n')
  await custom.exit
  assert.equal(server.closed, true)

  const basic = open({})
  assert.deepEqual(await basic.complete('Math.ma'), [['Math.max'], 'Math.ma'])
  basic.input.write('1 + 2\n_ * 3\n({\nvalue: 7\n})\n.exit\n')
  await basic.exit
  assert.equal(basic.text(), 'js> 3\njs> 9\njs> | | { value: 7 }\njs> ')

  // 自定义求值器的上下文在各行间保留数据，清空上下文后不再保留，也不写入脚本全局。
  const local = open({
    useGlobal: false,
    eval(code, context, filename, callback) {
      context.replCount = (context.replCount ?? 0) + 1
      callback(null, context.replCount)
    },
  })
  local.input.write('one\ntwo\n')
  assert.equal(local.server.context.replCount, 2)
  local.server.resetContext()
  assert.notEqual(local.server.context, globalThis)
  assert.equal(local.server.context.replCount, undefined)
  assert.equal(globalThis.replCount, undefined)
  local.input.write('next\n.exit\n')
  await local.exit
  assert.equal(local.text(), 'js> 1\njs> 2\njs> 1\njs> ')
} finally {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
}
'ok'
