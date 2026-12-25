const assert = require('node:assert/strict')
const { Console } = require('node:console')
const { channel } = require('node:diagnostics_channel')
for (const [name, arity] of [['dir', 2], ['assert', 1], ['table', 2]]) {
  assert.equal(console[name].length, 0)
  assert.equal(Console.prototype[name].length, arity)
}
const out = []
const err = []
const stdout = { write(text) { out.push(text) } }
const stderr = { write(text) { err.push(text) } }
const logger = new Console({
  stdout, stderr, ignoreErrors: false, groupIndentation: 3,
  inspectOptions: new Map([[stdout, { depth: 0 }], [stderr, { depth: 2 }]]),
})

// 同一个对象分别按目标流的深度格式化。多行消息的每一行都应缩进。
const nested = { a: { b: 3 } }
logger.log(nested)
logger.error(nested)
logger.group('outer')
logger.groupCollapsed()
logger.log('first\nsecond')
logger.groupEnd()
logger.warn('warning')
logger.groupEnd()
assert.deepEqual(out, ['{ a: [Object] }\n', 'outer\n', '      first\n      second\n'])
assert.deepEqual(err, ['{ a: { b: 3 } }\n', '   warning\n'])

// 订阅者取得格式化前的原始参数，修改应反映到实际写入结果。
const logs = channel('console.log')
const input = { n: 1 }
let observed
function receive(args) {
  observed = args[0]
  observed.n++
}
logs.subscribe(receive)
try {
  logger.log(input)
} finally {
  logs.unsubscribe(receive)
}
assert.equal(observed, input)
assert.equal(out.at(-1), '{ n: 2 }\n')

// 捕获警告原文，避免实际耗时和进程号进入两端输出。
const warnings = []
const emit = process.emitWarning
try {
  process.emitWarning = message => { warnings.push(message) }
  logger.count('x')
  logger.countReset('x')
  logger.countReset('x')
  logger.time('timer')
  logger.time('timer')
  logger.timeEnd('timer')
  logger.timeLog('timer')
  logger.timeEnd('timer')
} finally {
  process.emitWarning = emit
}
assert.deepEqual(warnings, [
  "Count for 'x' does not exist",
  "Label 'timer' already exists for console.time()",
  "No such label 'timer' for console.timeLog()",
  "No such label 'timer' for console.timeEnd()",
])
assert.throws(() => new Console({ stdout: {} }), { code: 'ERR_CONSOLE_WRITABLE_STREAM' })
assert.throws(() => new Console({ stdout, stderr: {} }), { code: 'ERR_CONSOLE_WRITABLE_STREAM' })
assert.throws(() => new Console({ stdout, groupIndentation: -1 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => new Console({ stdout, groupIndentation: '3' }), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
