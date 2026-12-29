import { alternateCall, operationTarget } from '../host-sync'
import { markSqlite, nativeSqlite } from './native'
import { wasmSqlite } from './wasm'
import { SQLTagStore, backupOptions, connectionOptions, databasePath, fileName, invalid, state } from './values'

// 由源引擎先备份到临时内存库，让 SQLite 检查写事务。直接序列化原连接可能包含尚未提交的页。
async function copyBetweenEngines(record, target, file, config) {
  const data = await record.engine.snapshot(record.db, config.source)
  // 只转换临时副本的 WAL 标志，实际目标仍由目标引擎按页备份并加锁。
  if (data[18] === 2 && data[19] === 2) data[18] = data[19] = 1
  const Open = operationTarget(target.DatabaseSync)
  const snapshot = await new Open(':memory:')
  try {
    await snapshot.deserialize(data)
    return await target.backup(snapshot, file, { ...config, source: 'main' })
  } finally {
    await snapshot.close()
  }
}

export function sqliteModule(request, system, fs) {
  const native = nativeSqlite(request, system, fs)
  if (!system.synchronousDatabases?.length) return native
  const selected = new Set(system.synchronousDatabases)
  const wasm = wasmSqlite(request, system, fs)
  const token = Symbol()
  const records = new WeakMap()

  // 路径在每次 open 时解析。文件名相同的不同挂载可以选不同引擎，打开失败不重试另一种实现。
  function target(file) {
    const name = databasePath(request, file)
    return { name: name ?? file, engine: selected.has(name) ? wasm : native }
  }
  function active(database) {
    const db = records.get(database)?.db
    if (!db?.isOpen) state('database is not open')
    return db
  }
  function open(record, wait) {
    if (record.db?.isOpen) state('database is already open')
    const { name, engine } = target(record.file)
    if (!record.db || record.name !== name) {
      record.db = new engine.api.DatabaseSync(name, { ...record.flags, open: false })
      record.engine = engine
      record.name = name
    }
    const db = record.db
    return wait ? operationTarget(db.open).call(db) : db.open()
  }

  // 只有配置了同步路径的会话需要转发。保留调用方的类和对象，避免延迟打开或重新打开时丢失子类字段。
  class DatabaseSync {
    constructor(location, options) {
      const record = location === token ? options : { file: fileName(location), flags: connectionOptions(options) }
      if (location !== token && record.flags.open) {
        const { name, engine } = target(record.file)
        record.db = new engine.api.DatabaseSync(name, record.flags)
        record.engine = engine
        record.name = name
      }
      records.set(this, record)
      markSqlite(this, 'sqliteDb')
      Object.defineProperties(this, {
        isOpen: { get: () => !!record.db?.isOpen, enumerable: true },
        isTransaction: { get: () => active(this).isTransaction, enumerable: true },
        limits: { get: () => active(this).limits, enumerable: true },
      })
    }
    open() { return open(records.get(this), false) }
    close() { return active(this).close() }
    [Symbol.dispose]() {
      if (this.isOpen) return this.close()
    }
    location(name) { return active(this).location(name) }
    exec(sql) { return active(this).exec(sql) }
    prepare(sql, settings) { return active(this).prepare(sql, settings) }
    function(name, settings, fn) { return active(this).function(name, settings, fn) }
    aggregate(name, settings) { return active(this).aggregate(name, settings) }
    setAuthorizer(fn) { return active(this).setAuthorizer(fn) }
    createSession(settings) { return active(this).createSession(settings) }
    applyChangeset(data, settings) { return active(this).applyChangeset(data, settings) }
    enableDefensive(value) { return active(this).enableDefensive(value) }
    enableLoadExtension(value) { return active(this).enableLoadExtension(value) }
    loadExtension(...args) { return active(this).loadExtension(...args) }
    serialize(name) { return active(this).serialize(name) }
    deserialize(data, settings) { return active(this).deserialize(data, settings) }
    createTagStore(size = 1000) {
      active(this)
      const store = new SQLTagStore(this, size)
      markSqlite(store, 'sqliteTag')
      return store
    }
  }
  markSqlite(DatabaseSync, 'sqliteClass')
  function construct(location, options) {
    const record = { file: fileName(location), flags: connectionOptions(options) }
    const Type = new.target === construct ? DatabaseSync : new.target
    if (!record.flags.open) return new Type(token, record)
    return Promise.resolve(open(record, true)).then(async () => {
      try {
        return new Type(token, record)
      } catch (error) {
        await record.db.close()
        throw error
      }
    })
  }
  alternateCall(DatabaseSync, construct)
  alternateCall(DatabaseSync.prototype.open, function () {
    return open(records.get(this), true)
  })
  alternateCall(DatabaseSync.prototype.prepare, function (...args) {
    const db = active(this)
    return operationTarget(db.prepare).apply(db, args)
  })
  function backup(database, path, options = {}) {
    const record = records.get(database)
    if (!record) invalid('sourceDb', 'an object')
    const db = active(database)
    const { name, engine } = target(fileName(path))
    if (engine === record.engine) return engine.api.backup(db, name, options)
    return copyBetweenEngines(record, engine.api, name, backupOptions(options))
  }
  for (const key of ['StatementSync', 'Session']) {
    const Type = native.api[key]
    wasm.api[key].prototype.constructor = Type
    Object.defineProperty(Type, Symbol.hasInstance, {
      value(value) {
        return Function.prototype[Symbol.hasInstance].call(this, value) || (this === Type && value instanceof wasm.api[key])
      },
    })
  }
  return { api: { ...native.api, DatabaseSync, backup }, get flush() { return wasm.flush } }
}
