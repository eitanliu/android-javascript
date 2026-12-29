const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sandbox = require('./sandbox.cjs')

// 默认参数只在省略或显式传 undefined 时求值，已有值和延迟打开不能加载运行库资源。
test('lazyDatabaseParameter', async t => {
  const run = await sandbox()
  t.after(run.close)
  const source = `
    const { DatabaseSync } = require('node:sqlite')
    function select(db = new DatabaseSync(':memory:'), other) {
      if (other) return db === other
      try { return db.prepare('SELECT 42 AS n').get().n }
      finally { db.close() }
    }
  `
  assert.equal(await run(source + 'const value = Promise.resolve(9); select(value, value)', true), 'true')
  assert.deepEqual(run.runtimeRequests, [])
  assert.equal(await run(source + '[select(), select(undefined)]', true), '[42,42]')
  assert.deepEqual(run.runtimeRequests, [])
})

// 与原生和 Android 授权目录执行相同的 WAL 事务、文件重开与备份检查。
test('sqliteFileInMemoryVolume', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const source = fs.readFileSync(path.join(__dirname, 'host-contracts/parity-sqlite-file.js'), 'utf8')
  assert.equal(await run(source, true), 'ok')
})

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
    const assert = require('node:assert/strict')
    assert.throws(() => db.exec("ATTACH 'outside.sqlite' AS other"), { errcode: 23 })
    const row = db.prepare('SELECT 6 * 7 AS value').get()
    db.close()
    row.value
  `
  assert.equal(await run(query, true), '42')
  assert.equal(await run(query, true), '42')
  assert.deepEqual(run.runtimeRequests, [])
})
