const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const repl = require('node:repl')
const vm = require('node:vm')

// 两条公开入口均省略 useGlobal 和 eval，只使用内存流，不连接控制台。
function open(construct) {
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', chunk => { text += chunk.toString() })
  const options = { input, output, terminal: false, prompt: 'js> ' }
  const server = construct ? new repl.REPLServer(options) : repl.start(options)
  const exited = new Promise(resolve => server.once('exit', resolve))
  assert.ok(server instanceof repl.REPLServer)
  assert.equal(server.useGlobal, false)
  assert.notEqual(server.context, globalThis)
  assert.ok(vm.isContext(server.context))
  return { server, input, exited, output: () => text }
}

const first = open(false)
const other = open(true)
globalThis.replParentProbe = 77
try {
  const previous = first.server.context
  const seed = { n: 20 }
  previous.seed = seed
  let reset
  first.server.once('reset', context => { reset = context })
  // 将声明、普通求值和点命令置于同一输入块。清空上下文后保留最后结果，不能沿用旧绑定。
  first.input.write([
    'let offset = 1',
    'const scale = 2',
    'function twice(n) { return n * scale }',
    'globalThis.replChildProbe = twice(seed.n + offset)',
    '_ + 1',
    'seed.n += 1',
    'typeof replParentProbe',
    'replChildProbe',
    '.clear',
    '_',
    'typeof offset',
    'typeof replChildProbe',
    '.exit',
    '',
  ].join('\n'))
  // 输入自然结束时仍应依次处理最后的表达式，包括末尾没有换行的那一行。
  other.input.end('typeof replChildProbe\nlet offset = 3\n({\nvalue: offset\n})\n_.value + 1')
  await Promise.all([first.exited, other.exited])
  assert.equal(first.output(), "js> undefined\njs> undefined\njs> undefined\njs> 42\njs> 43\njs> 21\njs> 'undefined'\njs> 42\njs> Clearing context...\njs> 42\njs> 'undefined'\njs> 'undefined'\njs> ")
  assert.equal(other.output(), "js> 'undefined'\njs> undefined\njs> | | { value: 3 }\njs> 4\njs> ")
  assert.equal(seed.n, 21)
  assert.equal(previous.replChildProbe, 42)
  assert.equal(reset, first.server.context)
  assert.notEqual(reset, previous)
  assert.equal(reset.seed, undefined)
  assert.equal(other.server.last, 4)
  assert.equal(globalThis.replChildProbe, undefined)
  assert.equal(globalThis.replParentProbe, 77)
} finally {
  first.server.close()
  other.server.close()
  delete globalThis.replParentProbe
}

const errors = open(false)
errors.input.end('throw Error("sample")\n_error.message\n_ = 7\n_ + 1\n_\n.exit\n')
await errors.exited
assert.equal(errors.output(), "js> Uncaught Error: sample\njs> 'sample'\njs> Expression assignment to _ now disabled.\n7\njs> 8\njs> 7\njs> ")
assert.equal(errors.server.lastError.message, 'sample')
assert.equal(errors.server.context._, 7)
'ok'
