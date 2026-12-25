import { alternateCall } from './host-sync'
import { engineLoader, check } from './sqlite/engine'
import { StatementSync, prepare } from './sqlite/statement'
import { Session, applyChangeset, createSession } from './sqlite/session'
import { defineFunction, setAuthorizer } from './sqlite/functions'
import { SQLTagStore, connectionOptions, fileName, flag, invalid, options, state } from './sqlite/values'

const limitNames = {
  length: 'LENGTH', sqlLength: 'SQL_LENGTH', column: 'COLUMN', exprDepth: 'EXPR_DEPTH',
  compoundSelect: 'COMPOUND_SELECT', vdbeOp: 'VDBE_OP', functionArg: 'FUNCTION_ARG',
  attach: 'ATTACHED', likePatternLength: 'LIKE_PATTERN_LENGTH', variableNumber: 'VARIABLE_NUMBER',
  triggerDepth: 'TRIGGER_DEPTH',
}
const deferred = Symbol()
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

  function connect(database) {
    const connection = connectionOf.get(database)
    if (connection.db) state('database is already open')
    const { file, flags } = connection
    if (!engine) throw Object.assign(new Error('SQLite requires a supported open call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    if (file !== ':memory:' && file !== '') check(engine, null, engine.capi.SQLITE_CANTOPEN)
    const handle = new engine.oo1.DB(':memory:', flags.readOnly ? 'r' : 'c')
    Object.assign(connection, { sqlite: engine, db: handle.pointer, handle })
    try {
      configure(database)
    } catch (error) {
      database.close()
      throw error
    }
  }

  async function open() {
    engine ??= await load()
    connect(this)
  }

  class DatabaseSync {
    constructor(path, settings, token) {
      const file = fileName(path)
      const flags = connectionOptions(settings)
      const connection = { file, flags, db: 0, handles: new Set(), functions: new Map() }
      connectionOf.set(this, connection)
      const limits = limitsFor(this)
      Object.defineProperties(this, {
        isOpen: { get: () => !!connection.db, enumerable: true },
        isTransaction: {
          get: () => !opened(this).sqlite.capi.sqlite3_get_autocommit(connection.db), enumerable: true,
        },
        limits: { get: () => { opened(this); return limits }, enumerable: true },
      })
      if (flags.open && token !== deferred) connect(this)
    }
    open() { connect(this) }
    close() {
      const connection = opened(this)
      for (const record of connection.handles) record.close()
      connection.handle.close()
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
      check(sqlite, db, sqlite.capi.sqlite3_exec(db, sql, 0, 0, 0))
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
    applyChangeset(changeset, config) { return applyChangeset(opened(this), changeset, config) }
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
      const bytes = wasm.allocFromTypedArray(buffer)
      const flags = c.SQLITE_DESERIALIZE_FREEONCLOSE | c.SQLITE_DESERIALIZE_RESIZEABLE
      check(sqlite, db, c.sqlite3_deserialize(db, name, bytes, size, size, flags))
    }
  }
  alternateCall(DatabaseSync, function (file, config) {
    const database = new DatabaseSync(file, config, deferred)
    if (!connectionOf.get(database).flags.open) return database
    return open.call(database).then(() => database)
  })
  alternateCall(DatabaseSync.prototype.open, open)
  return { api: { DatabaseSync, StatementSync, Session, constants: { ...NODE_SQLITE_CONSTANTS } } }
}
