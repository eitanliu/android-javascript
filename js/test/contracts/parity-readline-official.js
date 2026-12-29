const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { once, getEventListeners } = require('node:events')
const { promisify } = require('node:util')
const rl = require('node:readline')
const promises = require('node:readline/promises')
assert.equal(rl, require('readline'))
assert.equal(promises, rl.promises)
assert.equal((await import('node:readline/promises')).Interface, promises.Interface)

// 同一接口的迭代器共享消费位置。跨输入块的中文、CRLF、空行和尾行均保留。
const input = new PassThrough()
const reader = rl.createInterface({ input, crlfDelay: Infinity })
const iterator = reader[Symbol.asyncIterator]()
assert.equal(iterator, reader[Symbol.asyncIterator]())
const utf8 = Buffer.from('中文\r\n\n第三行\u2028最后')
input.write(utf8.subarray(0, 2))
input.write(utf8.subarray(2, 7))
input.end(utf8.subarray(7))
const lines = []
for await (const line of iterator) lines.push(line)
assert.deepEqual(lines, ['中文', '', '第三行', '最后'])
assert.equal(reader.closed, true)
assert.equal(input.listenerCount('data'), 0)
assert.equal(input.listenerCount('error'), 0)
assert.throws(() => reader.write('later'), { code: 'ERR_USE_AFTER_CLOSE' })
assert.throws(() => reader.resume(), { code: 'ERR_USE_AFTER_CLOSE' })
assert.throws(() => reader.question('?', () => {}), { code: 'ERR_USE_AFTER_CLOSE' })
reader.close()

// 回调版和 promisify 版的答案均不重复触发 line，完成后恢复原提示。
const source = new PassThrough()
const output = new PassThrough()
let text = ''
output.on('data', data => { text += data.toString() })
const classic = rl.createInterface({ input: source, output, prompt: 'old>' })
const answers = []
classic.on('line', line => answers.push('line:' + line))
classic.question('name?', answer => answers.push(answer))
source.write('first\nnext\n')
assert.deepEqual(answers, ['first', 'line:next'])
assert.equal(classic.getPrompt(), 'old>')
const second = promisify(classic.question).call(classic, 'value?')
source.write('42\n')
assert.equal(await second, '42')
assert.equal(text, 'name?value?')
assert.equal(classic.pause(), classic)
assert.equal(classic.pause(), undefined)
assert.equal(classic.resume(), classic)
assert.equal(classic.resume(), undefined)
classic[Symbol.dispose]()
assert.equal(classic.closed, true)

// 中止当前提问后可在同一输入上发起下一次提问。中止整个接口则关闭并解除监听。
const lifetime = new AbortController()
const ask = promises.createInterface({ input: source, output, signal: lifetime.signal })
const cancel = new AbortController()
const pending = ask.question('cancel?', { signal: cancel.signal })
cancel.abort('no')
await assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR', cause: 'no' })
await assert.rejects(ask.question('ignored', { signal: cancel.signal }), { code: 'ABORT_ERR' })
const final = ask.question('last?')
source.write('yes\n')
assert.equal(await final, 'yes')
assert.equal(text, 'name?value?cancel?\r\nlast?')
const closed = once(ask, 'close')
lifetime.abort()
await closed
await assert.rejects(ask.question('late'), { code: 'ERR_USE_AFTER_CLOSE' })
assert.equal(source.listenerCount('data'), 0)

// 用户先注册的监听器即使阻断后续普通事件，也不能阻止提问取消与接口释放。
for (const api of [rl, promises]) {
  const input = new PassThrough()
  const lifetime = new AbortController()
  const cancel = new AbortController()
  for (const { signal } of [lifetime, cancel]) {
    signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true })
  }
  const active = api.createInterface({ input, signal: lifetime.signal, prompt: 'old>' })
  try {
    const ask = api === rl ? promisify(active.question) : active.question
    const answer = ask.call(active, 'next?', { signal: cancel.signal })
    cancel.abort('stop')
    assert.equal(active.getPrompt(), 'old>')
    await assert.rejects(answer, { code: 'ABORT_ERR', cause: 'stop' })
    assert.equal(getEventListeners(cancel.signal, 'abort').length, 0)
    lifetime.abort()
    assert.equal(active.closed, true)
    assert.equal(input.listenerCount('data'), 0)
    assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0)
  } finally {
    active.close()
    input.destroy()
  }
}

// 终端 Ctrl+C 和空行 Ctrl+D 都应拒绝正在等待的 Promise，并关闭接口。
for (const name of ['c', 'd']) {
  const terminal = new PassThrough()
  const active = promises.createInterface({ input: terminal, terminal: true })
  const question = active.question('?')
  terminal.emit('keypress', '.', { ctrl: true, name })
  await assert.rejects(question, { name: 'AbortError', code: 'ABORT_ERR' })
  assert.equal(active.closed, true)
  terminal.destroy()
}

// 校验相对移动顺序、从零开始的坐标、清屏、成批提交和撤销。
text = ''
rl.cursorTo(output, 1, 2)
rl.moveCursor(output, -3, 4)
rl.clearLine(output, -1)
rl.clearScreenDown(output)
assert.equal(text, '\x1b[3;2H\x1b[3D\x1b[4B\x1b[1K\x1b[0J')
assert.throws(() => rl.cursorTo(output, undefined, 2), { code: 'ERR_INVALID_CURSOR_POS' })
assert.throws(() => rl.cursorTo(output, NaN), { code: 'ERR_INVALID_ARG_VALUE' })
text = ''
const batch = new promises.Readline(output)
assert.equal(batch.clearLine(0).rollback(), batch)
batch.cursorTo(4).cursorTo(0, 3).moveCursor(-2, 1).clearLine(1).clearScreenDown()
assert.equal(text, '')
await batch.commit()
assert.equal(text, '\x1b[5G\x1b[4;1H\x1b[2D\x1b[1B\x1b[0K\x1b[0J')
assert.throws(() => batch.clearLine(2), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => batch.moveCursor('left', 2), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new promises.Readline({}), { code: 'ERR_INVALID_ARG_TYPE' })
source.destroy()
output.destroy()

// 多行历史存成单条，回看时恢复输入顺序，逐行移动到边界后才切换到下一条历史。
for (const removeHistoryDuplicates of [false, true]) {
  const input = new PassThrough()
  const output = new PassThrough()
  const active = rl.createInterface({ input, output, terminal: true, removeHistoryDuplicates })
  const commands = []
  const entries = []
  active.on('line', value => commands.push(value))
  active.on('history', list => entries.push([...list]))
  const issue = value => {
    active.line = value
    active.cursor = value.length
    active.write(null, { name: 'enter' })
  }
  try {
    const pair = 'one\ntwo'
    const stored = 'two\rone'
    for (const line of [pair, 'other', pair, pair]) issue(line)
    assert.deepEqual(active.history, removeHistoryDuplicates ? [stored, 'other'] : [stored, 'other', stored])
    assert.equal(entries.length, 4)
    assert.deepEqual(commands, [stored, 'other', stored, stored])
    active.write(null, { name: 'up' })
    assert.equal(active.line, pair)
    active.write(null, { name: 'up' })
    assert.equal(active.historyIndex, 0)
    assert.equal(active.cursor, 3)
    active.write(null, { name: 'up' })
    assert.equal(active.line, 'other')
    active.write(null, { name: 'down' })
    assert.equal(active.line, pair)
    active.write(null, { name: 'enter' })
    assert.equal(commands.at(-1), 'one\rtwo')
    active.once('history', list => list.shift())
    issue('removed\nentry')
    assert.equal(commands.at(-1), 'entry\rremoved')
    assert.equal(active.history.includes('entry\rremoved'), false)
  } finally {
    active.close()
    input.destroy()
    output.destroy()
  }
}
'ok'
