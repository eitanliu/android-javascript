const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sandbox = require('./sandbox.cjs')

const folder = path.join(__dirname, 'contracts')
const exits = path.join(__dirname, 'process-exit')
for (const file of fs.readdirSync(exits).filter(name => name.endsWith('.js'))) {
  for (const memoryFileSystem of [false, true]) {
    // 退出码和会话终止不能由脚本的 catch 改写。
    test(file + (memoryFileSystem ? ' memory' : ''), { timeout: 5000 }, async t => {
      const run = await sandbox({}, {}, { memoryFileSystem })
      t.after(run.close)
      const source = fs.readFileSync(path.join(exits, file), 'utf8')
      await assert.rejects(run(source, true), { exitCode: Number(/-(\d+)\.js$/.exec(file)[1]) })
    })
  }
}
for (const file of fs.readdirSync(folder).filter(name => name.endsWith('.js'))) {
  const modes = file.startsWith('parity-memory') ? [true] : file.startsWith('parity-') ? [false, true] : [false]
  for (const memoryFileSystem of modes) {
    // 两端使用同一份行为断言，共有模块再用另一种文件模式复核。
    test(path.basename(file, '.js') + (memoryFileSystem ? ' memory' : ''), async t => {
      const run = await sandbox({}, {}, { memoryFileSystem })
      t.after(run.close)
      const source = fs.readFileSync(path.join(folder, file), 'utf8')
      assert.equal(await run(source, true), 'ok')
    })
  }
}
