const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const repl = require('node:repl')

// 终端编辑只使用调用方的流。记录原始模式开关，不打开进程终端或发送系统信号。
async function session(construct, action) {
  const input = new PassThrough()
  const output = new PassThrough()
  const calls = []
  const raw = []
  const events = []
  let text = ''
  input.setRawMode = value => raw.push(value)
  output.on('data', chunk => { text += chunk.toString() })
  const options = {
    input, output, terminal: true, preview: false, prompt: 'js> ', historySize: 2,
    eval(code, context, filename, callback) {
      calls.push(code)
      callback(null, code.trim())
    },
    writer: value => '<' + value + '>',
  }
  const server = construct ? new repl.REPLServer(options) : repl.start(options)
  const exit = new Promise(resolve => server.once('exit', resolve))
  for (const name of ['pause', 'exit', 'close']) server.on(name, () => events.push(name))
  try {
    assert.equal(server.terminal, true)
    assert.equal(server.input, input)
    assert.equal(server.output, output)
    assert.deepEqual(raw, [true])
    assert.equal(input.listenerCount('keypress'), 1)
    assert.equal(output.listenerCount('resize'), 1)
    await action(server, input, calls, () => text)
    await exit
    assert.deepEqual(events, ['pause', 'exit', 'close'])
    assert.deepEqual(raw, [true, false])
    assert.equal(server.closed, true)
    assert.equal(input.listenerCount('keypress'), 0)
    assert.equal(input.listenerCount('error'), 0)
    assert.equal(input.listenerCount('end'), 0)
    assert.equal(output.listenerCount('resize'), 0)
    assert.equal(output.destroyed, false)
    assert.throws(() => server.write('later'), { code: 'ERR_USE_AFTER_CLOSE' })
  } finally {
    server.close()
    input.destroy()
    output.destroy()
  }
}

// 行中插入、按键删除以及流式输入共用光标和历史记录。
await session(false, (server, input, calls, text) => {
  assert.equal(server.getPrompt(), 'js> ')
  server.write('13')
  server.write(null, { name: 'left' })
  server.write('2')
  assert.equal(server.line, '123')
  assert.deepEqual(server.getCursorPos(), { cols: 6, rows: 0 })
  server.write(null, { name: 'return' })
  assert.ok(text().includes('\x1b[1C\r\n<123>\n'))
  input.write('abcd\x7f\r')
  server.write('end\n')
  assert.deepEqual(calls, ['123\n', 'abc\n', 'end\n'])
  assert.equal(server.last, 'end')
  assert.deepEqual(server.history, ['end', 'abc'])
  input.write('.exit\r')
})

// Ctrl+C 丢弃正在编辑的输入，连续两次空行 Ctrl+C 才退出。
await session(true, (server, input, calls, text) => {
  input.write('discard\x03')
  assert.equal(server.line, '')
  input.write('go\r')
  assert.deepEqual(calls, ['go\n'])
  input.write('\x03')
  assert.ok(text().includes('(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n'))
  input.write('\x03')
})

await session(false, (server, input, calls, text) => {
  input.write('\x04')
  assert.ok(text().endsWith('\r\n'))
  assert.deepEqual(calls, [])
})

await session(true, server => {
  server.close()
  server.close()
})
'ok'
