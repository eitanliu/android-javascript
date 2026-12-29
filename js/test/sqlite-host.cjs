const { DatabaseSync, backup, constants } = require('node:sqlite')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

// 桌面隔离测试没有 JNI。用 Node 原生 SQLite 接收位置参数、语句和备份请求，脚本路径只用作映射键。
// 命名绑定、授权、回调和变更集由 Node 与 Android 的宿主契约直接对照。
module.exports = function sqliteHost() {
  const directory = mkdtempSync(join(tmpdir(), 'sqlite-host-'))
  const files = new Map()
  const connections = new Map()
  let next = 0

  function open(name, config, image) {
    let file = name
    if (name !== ':memory:') {
      if (image == null) throw Object.assign(Error('unable to open database file'), { code: 'ERR_SQLITE_ERROR', errcode: 14 })
      file = files.get(name)
      if (!file) {
        file = join(directory, String(files.size) + '.db')
        writeFileSync(file, Buffer.from(image, 'base64'))
        files.set(name, file)
      }
    }
    const db = new DatabaseSync(file, { ...config, open: true, allowExtension: false })
    // 测试脚本和 Android 一样只操作分配的文件，不能经 SQL 打开桌面上的其他路径。
    db.setAuthorizer((action, name, value) => {
      if (action === constants.SQLITE_ATTACH && name !== ':memory:') return constants.SQLITE_DENY
      if (action === constants.SQLITE_PRAGMA && value != null &&
          ['temp_store_directory', 'data_store_directory'].includes(name.toLowerCase())) return constants.SQLITE_DENY
      return constants.SQLITE_OK
    })
    const limits = Object.keys(db.limits).map(key => {
      const original = db.limits[key]
      db.limits[key] = 0
      const min = db.limits[key]
      db.limits[key] = Infinity
      const max = db.limits[key]
      db.limits[key] = original
      return [min, max, original]
    })
    const id = ++next
    connections.set(id, { db, file, readOnly: config.readOnly, statements: new Map() })
    return { id, limits }
  }
  function decode([, type, value]) {
    if (type === 1) return BigInt(value)
    if (type === 2) return Number(value)
    if (type === 4) return Buffer.from(value, 'base64')
    return type === 5 ? null : value
  }
  function encode(value) {
    if (value === null) return [5]
    if (typeof value === 'bigint') return [1, String(value)]
    if (typeof value === 'number') return [2, String(value)]
    if (typeof value === 'string') return [3, value]
    return [4, Buffer.from(value).toString('base64')]
  }
  async function perform(action, id, first, second, third) {
    if (action === 'open') return open(id, first, third)
    const connection = connections.get(id)
    const { db, file, statements } = connection
    let value
    if (action === 'close') {
      db.close()
      connections.delete(id)
      return {}
    } else if (action === 'exec') {
      db.exec(first)
    } else if (action === 'prepare') {
      const statement = db.prepare(first, { readBigInts: true, returnArrays: true })
      const key = ++next
      statements.set(key, statement)
      value = { id: key, source: statement.sourceSQL, expanded: statement.expandedSQL, columns: statement.columns(), parameters: [] }
    } else if (action === 'query') {
      const statement = statements.get(first)
      const result = statement[second](...third.map(decode))
      const rows = second === 'all' ? result : second === 'get' && result ? [result] : []
      value = { expanded: statement.expandedSQL, rows: rows.map(row => row.map(encode)) }
      if (second === 'run') {
        value.changes = String(result.changes)
        value.lastInsertRowid = String(result.lastInsertRowid)
      }
    } else if (action === 'finalize') {
      statements.get(first)?.close()
      statements.delete(first)
    } else if (action === 'limit') {
      db.limits[Object.keys(db.limits)[first]] = second
    } else if (action === 'backupStart') {
      connection.source = connections.get(first).db
      connection.config = { source: second, target: third }
    } else if (action === 'backupStep') {
      if (!connection.steps) {
        const steps = connection.steps = []
        const totalPages = await backup(connection.source, file, {
          ...connection.config, rate: first, progress: step => steps.push(step),
        })
        steps.push({ totalPages, remainingPages: 0, done: true })
      }
      value = connection.steps.shift()
    } else if (action === 'backupEnd') {
      connection.steps = undefined
    } else {
      throw Error('Unsupported desktop SQLite operation: ' + action)
    }
    const result = { value, transaction: db.isTransaction }
    if (file !== ':memory:' && !connection.readOnly && !db.isTransaction && ['exec', 'query', 'backupEnd'].includes(action)) {
      result.image = readFileSync(file).toString('base64')
      if (existsSync(file + '-wal')) result.wal = readFileSync(file + '-wal').toString('base64')
    }
    return result
  }
  return {
    perform,
    close() {
      for (const { db } of connections.values()) db.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
