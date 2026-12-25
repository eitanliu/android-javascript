const test = require('node:test')
const assert = require('node:assert/strict')
const sandbox = require('./sandbox.cjs')

// 不带前缀时按 npm 解析。仅解析内置模块和创建延迟连接不能加载 SQLite。
test('lazySqlite', async t => {
  const run = await sandbox({ 'node_modules/sqlite/index.js': "module.exports = 'package'" })
  t.after(run.close)
  assert.equal(await run("require('sqlite')", true), 'package')
  assert.equal(await run("new (require('node:sqlite').DatabaseSync)(':memory:', { open: false }).isOpen", true), 'false')
  assert.deepEqual(run.runtimeRequests, [])
  const query = `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(':memory:')
    const row = db.prepare('SELECT 6 * 7 AS value').get()
    db.close()
    row.value
  `
  assert.equal(await run(query, true), '42')
  assert.equal(await run(query, true), '42')
  assert.deepEqual(run.runtimeRequests, ['sqlite3.js', 'sqlite3.wasm'])
})
