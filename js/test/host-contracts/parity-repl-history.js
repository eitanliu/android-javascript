const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { once } = require('node:events')
const { PassThrough } = require('node:stream')
const repl = require('node:repl')

function open() {
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', chunk => { text += chunk.toString() })
  const server = repl.start({
    input, output, terminal: false, prompt: '',
    eval(code, context, filename, callback) { callback(null, code.trim()) },
  })
  return { server, input, text: () => text }
}

async function setup(server, options) {
  const result = await new Promise((resolve, reject) => {
    server.setupHistory(options, (error, active) => error ? reject(error) : resolve(active))
  })
  assert.equal(result, server)
  assert.equal(server.paused, false)
}

async function finish(server) {
  const done = once(server, 'exit')
  server.close()
  await done
}

// 空路径同步完成且不持久化。不给出回调时只设置内存历史，不应访问磁盘。
const disabled = open()
try {
  let called = false
  assert.equal(disabled.server.setupHistory('   ', (error, server) => {
    assert.equal(error, null)
    assert.equal(server, disabled.server)
    called = true
  }), undefined)
  assert.equal(called, true)
  disabled.server.setupHistory({ filePath: 'unused.history', history: ['local'], size: 4 })
  assert.deepEqual(disabled.server.history, ['local'])
  assert.equal(disabled.server.historySize, 4)
  assert.equal(disabled.server.historyIndex, -1)
  await assert.rejects(fs.readFile('unused.history'), { code: 'ENOENT' })
  assert.throws(() => disabled.server.setupHistory({ history: false }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => disabled.server.setupHistory({ size: -1 }), { code: 'ERR_OUT_OF_RANGE' })
} finally {
  await finish(disabled.server)
}

// 非终端流不会自动添加输入行。保留载入期间已有的历史，并在 line 事件后写回公开数组。
const file = 'local-repl.history'
await fs.writeFile(file, '旧记录一\r\n旧记录二\n第三条')
const active = open()
try {
  const events = []
  active.server.once('pause', () => events.push('pause'))
  active.server.once('flushHistory', () => events.push('flush'))
  active.server.once('resume', () => events.push('resume'))
  await setup(active.server, { filePath: file, history: ['pending'], size: 3 })
  assert.deepEqual(events, ['pause', 'flush', 'resume'])
  assert.deepEqual(active.server.history, ['pending', '旧记录一', '旧记录二'])
  assert.equal(await fs.readFile(file, 'utf8'), 'pending\n旧记录一\n旧记录二')
  active.server.history.unshift('新记录')
  const flushed = once(active.server, 'flushHistory')
  active.input.write('not automatically stored\n')
  assert.equal(active.server.isFlushing, true)
  await flushed
  assert.equal(active.server.isFlushing, false)
  assert.equal(await fs.readFile(file, 'utf8'), '新记录\npending\n旧记录一\n旧记录二')
} finally {
  await finish(active.server)
}
const reopened = open()
try {
  await setup(reopened.server, file)
  assert.deepEqual(reopened.server.history, ['新记录', 'pending', '旧记录一', '旧记录二'])
} finally {
  await finish(reopened.server)
}
const failure = open()
try {
  await setup(failure.server, 'missing-parent/history')
  assert.match(failure.text(), /Could not open history file/)
  assert.match(failure.text(), /will not be persisted/)
} finally {
  await finish(failure.server)
}
'ok'
