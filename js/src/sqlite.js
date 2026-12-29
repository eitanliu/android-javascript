import { alternateCall } from './host-sync'
import { engineLoader, check } from './sqlite/engine'
import { installEncoding } from './sqlite/encoding'
import { StatementSync, prepare } from './sqlite/statement'
import { Session, applyChangeset, createSession } from './sqlite/session'
import { defineFunction, setAuthorizer } from './sqlite/functions'
import { sqliteFiles } from './sqlite/storage'
import { SQLTagStore, connectionOptions, fileName, flag, invalid, options, outOfRange, state } from './sqlite/values'

const limitNames = {
  length: 'LENGTH', sqlLength: 'SQL_LENGTH', column: 'COLUMN', exprDepth: 'EXPR_DEPTH',
  compoundSelect: 'COMPOUND_SELECT', vdbeOp: 'VDBE_OP', functionArg: 'FUNCTION_ARG',
  attach: 'ATTACHED', likePatternLength: 'LIKE_PATTERN_LENGTH', variableNumber: 'VARIABLE_NUMBER',
  triggerDepth: 'TRIGGER_DEPTH',
}
const prepared = Symbol()
const connectionOf = new WeakMap()

function opened(database) {
  const connection = connectionOf.get(database)
  if (!connection?.db) state('database is not open')
  return connection
}

function limitsFor(database) {
  const limits = {}
  for (const [key, suffix] of Object.entries(limitNames)) {
    function access(value) {
      const { sqlite, db } = opened(database)
      const c = sqlite.capi
      return c.sqlite3_limit(db, c['SQLITE_LIMIT_' + suffix], value)
    }
    Object.defineProperty(limits, key, {
      enumerable: true, get: () => access(-1),
      set(value) {
        if (!Number.isInteger(value)) invalid(key, 'an integer')
        access(value)
      },
    })
  }
  return limits
}

function configure(database) {
  const { sqlite, db, flags } = opened(database)
  const c = sqlite.capi
  const set = (key, value) => check(sqlite, db, c.sqlite3_db_config(db, c['SQLITE_DBCONFIG_' + key], +value, 0))
  set('ENABLE_FKEY', flags.enableForeignKeyConstraints)
  set('DQS_DDL', flags.enableDoubleQuotedStringLiterals)
  set('DQS_DML', flags.enableDoubleQuotedStringLiterals)
  set('DEFENSIVE', flags.defensive)
  check(sqlite, db, c.sqlite3_busy_timeout(db, flags.timeout))
  database.exec('PRAGMA page_size = 4096')
  for (const key of Object.keys(limitNames)) {
    if (flags.limits[key] !== undefined) database.limits[key] = flags.limits[key]
  }
}

export function sqliteModule(request, system, fs) {
  const load = engineLoader(request)
  let engine
  let storage

  function connect(database) {
    const connection = connectionOf.get(database)
    if (connection.db) state('database is already open')
    const { file, flags } = connection
    if (!engine) throw Object.assign(new Error('SQLite requires a supported open call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    const handle = file === ':memory:' || file === ''
      ? new engine.oo1.DB(':memory:', flags.readOnly ? 'r' : 'c')
      : storage.attach(connection)
    Object.assign(connection, { sqlite: engine, db: handle.pointer, handle })
    try {
      configure(database)
      installEncoding(connection)
      if (connection.encodingModule) setAuthorizer(connection, null)
    } catch (error) {
      database.close()
      throw error
    }
  }

  async function ready(file, flags) {
    engine ??= await load()
    storage ??= sqliteFiles(engine, request, system.memoryFileSystem, fs)
    if (!system.memoryFileSystem || request.volume) request.beforeFile = storage.flush
    if (file && file !== ':memory:') await storage.prepare(file, !flags.readOnly)
  }

  async function open() {
    const connection = connectionOf.get(this)
    if (connection.db) state('database is already open')
    await ready(connection.file, connection.flags)
    connect(this)
  }

  class DatabaseSync {
    constructor(path, settings, token) {
      const file = fileName(path)
      const flags = token === prepared ? settings : connectionOptions(settings)
      const connection = { file, flags, db: 0, handles: new Set(), functions: new Map() }
      connection.commit = () => storage.committed(connection)
      connectionOf.set(this, connection)
      const limits = limitsFor(this)
      Object.defineProperties(this, {
        isOpen: { get: () => !!connection.db, enumerable: true },
        isTransaction: {
          get: () => !opened(this).sqlite.capi.sqlite3_get_autocommit(connection.db), enumerable: true,
        },
        limits: { get: () => { opened(this); return limits }, enumerable: true },
      })
      if (flags.open) connect(this)
    }
    open() { connect(this) }
    close() {
      const connection = opened(this)
      for (const record of connection.handles) record.close()
      connection.handle.close()
      connection.encodingModule?.dispose()
      connection.encodingModule = undefined
      connection.authorize = undefined
      storage.detach(connection)
      for (const dispose of connection.functions.values()) dispose()
      connection.functions.clear()
      connection.db = 0
    }
    [Symbol.dispose]() {
      if (this.isOpen) this.close()
    }
    location(name = 'main') {
      const { sqlite, db } = opened(this)
      if (typeof name !== 'string') invalid('dbName', 'a string')
      return sqlite.capi.sqlite3_db_filename(db, name) || null
    }
    exec(sql) {
      const { sqlite, db } = opened(this)
      if (typeof sql !== 'string') invalid('sql', 'a string')
      const rc = sqlite.capi.sqlite3_exec(db, sql, 0, 0, 0)
      try {
        check(sqlite, db, rc)
      } finally {
        opened(this).commit()
      }
    }
    prepare(sql, settings) {
      return prepare(opened(this), sql, settings)
    }
    function(name, config, fn) {
      defineFunction(opened(this), name, config, fn)
    }
    aggregate(name, config) {
      defineFunction(opened(this), name, config, undefined, true)
    }
    setAuthorizer(callback) { setAuthorizer(opened(this), callback) }
    createTagStore(maxSize = 1000) {
      opened(this)
      return new SQLTagStore(this, maxSize)
    }
    createSession(config) { return createSession(opened(this), config) }
    applyChangeset(changeset, config) {
      const connection = opened(this)
      const result = applyChangeset(connection, changeset, config)
      connection.commit()
      return result
    }
    enableDefensive(active) {
      const { sqlite, db } = opened(this)
      const c = sqlite.capi
      check(sqlite, db, c.sqlite3_db_config(db, c.SQLITE_DBCONFIG_DEFENSIVE, +flag(active, 'active'), 0))
    }
    enableLoadExtension(allow) {
      const { flags } = opened(this)
      if (flag(allow, 'allow') && !flags.allowExtension) {
        state('Cannot enable extension loading because it was disabled at database creation.')
      }
      if (allow) state('extension loading is not available')
    }
    loadExtension() {
      opened(this)
      state('extension loading is not allowed')
    }
    serialize(name = 'main') {
      const { sqlite, db } = opened(this)
      if (typeof name !== 'string') invalid('dbName', 'a string')
      return sqlite.capi.sqlite3_js_db_export(db, name)
    }
    deserialize(buffer, config = {}) {
      const { sqlite, db } = opened(this)
      if (!(buffer instanceof Uint8Array)) invalid('buffer', 'a Uint8Array')
      options(config)
      const name = config.dbName ?? 'main'
      if (typeof name !== 'string') invalid('options.dbName', 'a string')
      const { capi: c, wasm } = sqlite
      const size = BigInt(buffer.length)
      const bytes = wasm.allocFromTypedArray(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
      const flags = c.SQLITE_DESERIALIZE_FREEONCLOSE | c.SQLITE_DESERIALIZE_RESIZEABLE
      check(sqlite, db, c.sqlite3_deserialize(db, name, bytes, size, size, flags))
    }
  }
  alternateCall(DatabaseSync, function construct(path, config) {
    const Type = new.target === construct ? DatabaseSync : new.target
    const file = fileName(path)
    const flags = connectionOptions(config)
    const create = () => new Type(file, flags, prepared)
    return flags.open ? ready(file, flags).then(create) : create()
  })
  alternateCall(DatabaseSync.prototype.open, open)
  function backup(sourceDb, path, config = {}) {
    if (!connectionOf.has(sourceDb)) invalid('sourceDb', 'an object')
    const source = opened(sourceDb)
    const file = fileName(path)
    options(config)
    for (const key of ['source', 'target']) {
      if (config[key] !== undefined && typeof config[key] !== 'string') invalid('options.' + key, 'a string')
    }
    if (config.progress !== undefined && typeof config.progress !== 'function') invalid('options.progress', 'a function')
    const rate = config.rate === undefined ? 100 : config.rate
    if (!Number.isInteger(rate) || rate <= 0) outOfRange('The "options.rate" argument must be a positive integer.')
    return copy(source, file, config, rate)
  }
  async function copy(source, file, config, rate) {
    const target = new DatabaseSync(file, { open: false })
    await open.call(target)
    const dest = opened(target)
    const { sqlite } = source
    const c = sqlite.capi
    try {
      const handle = c.sqlite3_backup_init(dest.db, config.target ?? 'main', source.db, config.source ?? 'main')
      if (!handle) check(sqlite, dest.db, c.sqlite3_errcode(dest.db) || c.SQLITE_ERROR)
      let totalPages
      let done
      try {
        while (!done) {
          const rc = c.sqlite3_backup_step(handle, rate)
          check(sqlite, dest.db, rc)
          totalPages = c.sqlite3_backup_pagecount(handle)
          done = rc === c.SQLITE_DONE
          if (!done) {
            config.progress?.({ totalPages, remainingPages: c.sqlite3_backup_remaining(handle) })
            await new Promise(resolve => setImmediate(resolve))
          }
        }
      } finally {
        const rc = c.sqlite3_backup_finish(handle)
        if (done) check(sqlite, dest.db, rc)
      }
      dest.commit()
      await storage.flush()
      return totalPages
    } finally {
      target.close()
    }
  }
  return {
    api: { DatabaseSync, StatementSync, Session, constants: { ...NODE_SQLITE_CONSTANTS }, backup },
    get flush() { return storage?.flush },
  }
}
