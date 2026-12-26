const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const sandbox = require('./sandbox.cjs')

// 同一套公开历史断言也必须直接在内存卷执行，不借用宿主目录权限。
test('replHistoryInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const source = fs.readFileSync(path.join(__dirname, 'host-contracts/parity-repl-history.js'), 'utf8')
  assert.equal(await run(source, true), 'ok')
})

// 用短条目覆盖长历史并立即关闭。退出时磁盘映像只应包含新的完整 UTF-8 字节。
test('replHistoryTruncatesStaleTail', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const fs = require('node:fs/promises')
    const { PassThrough } = require('node:stream')
    const { once } = require('node:events')
    const input = new PassThrough()
    const server = require('node:repl').start({
      input, output: new PassThrough(), terminal: false,
      eval(code, context, filename, callback) { callback() },
    })
    const file = 'short.history'
    await fs.writeFile(file, 'longer record\\nobsolete')
    await new Promise((resolve, reject) => server.setupHistory(file, error => error ? reject(error) : resolve()))
    server.history = ['短']
    const exit = once(server, 'exit')
    input.write('line\\n')
    server.close()
    await exit
    return await fs.readFile(file, 'utf8')
  `, true)
  assert.equal(result, '短')
})

// 在延迟写入之前切换配置，旧文件与新文件必须只包含各自的记录。
test('replHistoryKeepsFilesSeparate', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const fs = require('node:fs/promises')
    const { PassThrough } = require('node:stream')
    const { once } = require('node:events')
    const input = new PassThrough()
    const server = require('node:repl').start({
      input, output: new PassThrough(), terminal: false,
      eval(code, context, filename, callback) { callback() },
    })
    await new Promise(resolve => server.setupHistory('original.history', resolve))
    server.history.unshift('original')
    input.write('first\\n')
    await new Promise(resolve => server.setupHistory({
      filePath: 'replacement.history', history: ['replacement'], onHistoryFileLoaded: resolve,
    }))
    const exit = once(server, 'exit')
    server.close()
    await exit
    return await Promise.all(['original.history', 'replacement.history'].map(file => fs.readFile(file, 'utf8')))
  `, true)
  assert.deepEqual(JSON.parse(result), ['original', 'replacement'])
})
