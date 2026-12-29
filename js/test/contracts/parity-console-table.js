const assert = require('node:assert/strict')
const { Console } = require('node:console')
const { channel } = require('node:diagnostics_channel')
const { EventEmitter } = require('node:events')
const { Writable } = require('node:stream')
const { inspect, stripVTControlCharacters } = require('node:util')

const lines = []
const stdout = { write(text) { lines.push(text) } }
const logger = new Console({ stdout, ignoreErrors: false })

// 整张表只写一次。列按属性顺序排列，缺失字段留空，普通值单列显示。
function table(data, fields) {
  logger.table(data, fields)
  assert.equal(lines.length, 1)
  return lines.pop().split('\n')
}
assert.deepEqual(table({ alpha: { x: 10 }, beta: 5 }), [
  '┌─────────┬────┬────────┐',
  '│ (index) │ x  │ Values │',
  '├─────────┼────┼────────┤',
  '│ alpha   │ 10 │        │',
  '│ beta    │    │ 5      │',
  '└─────────┴────┴────────┘',
  '',
])
assert.deepEqual(table([{ z: 1, m: 'yes' }, { x: 3 }], ['m', '__proto__', 'z']), [
  '┌─────────┬───────┬───────────┬───┐',
  '│ (index) │ m     │ __proto__ │ z │',
  '├─────────┼───────┼───────────┼───┤',
  "│ 0       │ 'yes' │           │ 1 │",
  '│ 1       │       │           │   │',
  '└─────────┴───────┴───────────┴───┘',
  '',
])
assert.equal(Object.hasOwn(Object.prototype, '0'), false)
assert.equal(table([{ value: [1, 2, 3, 4], o: { a: 1, b: 2, c: 3 } }])[3],
  '│ 0       │ [ 1, 2, 3, ... 1 more item ] │ [Object] │')
assert.equal(table([]).length, 5)
assert.deepEqual(table(false), ['false', ''])
assert.throws(() => logger.table(null, false), { code: 'ERR_INVALID_ARG_TYPE' })

// 多字节字符按终端宽度对齐，ANSI 颜色指令不占列。
assert.deepEqual(table([{ 词: '中文', 名: 'A' }, { 词: 'A', 名: '🧑‍💻' }]), [
  '┌─────────┬────────┬────────┐',
  '│ (index) │ 词     │ 名     │',
  '├─────────┼────────┼────────┤',
  "│ 0       │ '中文' │ 'A'    │",
  "│ 1       │ 'A'    │ '🧑‍💻' │",
  '└─────────┴────────┴────────┘',
  '',
])
const plain = table([1, 2]).join('\n')
new Console({ stdout, ignoreErrors: false, colorMode: true }).table([1, 2])
const colored = lines.pop()
assert.match(colored, /\x1b\[/)
assert.equal(stripVTControlCharacters(colored), plain)
const map = table(new Map([['猫', 3], [4, '长字']]))
assert.equal(map[1], '│ (iteration index) │ Key  │ Values │')
assert.equal(map[3], "│ 0                 │ '猫' │ 3      │")
const set = table(new Set(['a', 1]))
assert.equal(set[1], '│ (iteration index) │ Values │')
assert.equal(set[4], '│ 1                 │ 1      │')

// 发布日志和格式化都可能替换输出流，当次写入需要采用最后一次替换的流。
assert.equal(Console.prototype.dirxml, Console.prototype.log)
assert.equal(Console.prototype.groupCollapsed, Console.prototype.group)
const moved = []
const destination = { write(text) { moved.push(text) } }
const logs = channel('console.log')
function move(args) {
  logger._stdout = destination
  args[0] = 'from subscriber'
}
logs.subscribe(move)
try {
  logger.dirxml('original')
} finally {
  logs.unsubscribe(move)
}
logger._stdout = stdout
logger.log({
  [inspect.custom]() {
    logger._stdout = destination
    return 'from inspector'
  },
})
assert.deepEqual(lines, [])
assert.deepEqual(moved, ['from subscriber\n', 'from inspector\n'])

// 既有错误监听器只调用一次。没有监听器时，控制台应处理同步和异步失败。
for (const asyncWrite of [false, true]) {
  for (const observe of [false, true]) {
    const failure = new Error('write failed')
    const events = []
    const stream = new Writable({
      write(chunk, encoding, done) {
        events.push(this.listenerCount('error'))
        if (asyncWrite) setImmediate(done, failure)
        else done(failure)
      },
    })
    if (observe) stream.on('error', error => events.push(error))
    const closed = new Promise(resolve => stream.once('close', resolve))
    new Console(stream).log('value')
    await closed
    assert.deepEqual(events, observe ? [1, failure] : [1])
    assert.equal(stream.listenerCount('error'), Number(observe))
    assert.equal(stream.errored, failure)
  }
}
const broken = new EventEmitter()
broken.write = () => { throw Error('synchronous') }
new Console(broken).warn('ignored')
assert.equal(broken.listenerCount('error'), 0)
assert.throws(() => new Console({ stdout: broken, ignoreErrors: false }).log('error'), /synchronous/)
'ok'
