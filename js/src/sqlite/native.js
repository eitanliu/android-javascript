import { alternateCall } from '../host-sync'
import { callbacks } from './callbacks'
import { connectionFactory } from './native-connection'
import {
  SQLTagStore, backupOptions, bindings, connectionOptions, fileName, flag, illegal, int64, integer, invalid, options,
  state, statementFlags,
} from './values'

const token = Symbol()
const connections = new WeakMap()
const kinds = new WeakMap()
export const sqliteKind = value => kinds.get(value)
export function markSqlite(value, kind) {
  kinds.set(value, kind)
}

function opened(database) {
  const connection = connections.get(database)
  if (!connection?.id) state('database is not open')
  return connection
}

function encode(index, value) {
  if (value === null) return [index, 5]
  if (typeof value === 'number') return [index, 2, String(value)]
  if (typeof value === 'string') return [index, 3, value]
  if (typeof value === 'boolean') return [index, 1, +value]
  if (typeof value === 'bigint') return [index, 1, String(int64(value))]
  if (ArrayBuffer.isView(value)) {
    const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    return [index, 4, data.toString('base64')]
  }
  throw Object.assign(new TypeError('Provided value cannot be bound to SQLite parameter ' + index + '.'), {
    code: 'ERR_INVALID_ARG_TYPE',
  })
}

function decode([type, value], big) {
  if (type === 1) return integer(value, big)
  if (type === 2) return Number(value)
  if (type === 4) return Uint8Array.from(Buffer.from(value, 'base64'))
  return value
}

function rows(items) {
  let current = 0
  return {
    [Symbol.iterator]() { return this },
    next() {
      const done = current >= items.length
      return Object.assign(Object.create(null), { done, value: done ? null : items[current++] })
    },
    return() {
      current = items.length
      return this.next()
    },
  }
}

export function nativeSqlite(request, system, fs) {
  const handlers = callbacks(request)
  const create = connectionFactory(request, system, fs, handlers)
  const finalizer = new FinalizationRegistry(({ connection, id }) => {
    if (connection.id) connection.send('finalize', id).catch(() => {})
  })

  class StatementSync {
    #db
    #flags
    #source
    #statement
    #preparing
    #closed = false

    constructor(permission, database, sql, config) {
      if (permission !== token) illegal()
      kinds.set(this, 'sqliteStatement')
      this.#db = database
      this.#source = sql
      const { flags } = opened(database)
      const defaults = Object.fromEntries(Object.keys(statementFlags).map(key => [key, flags[key]]))
      this.#flags = options(config, defaults)
      Object.defineProperties(this, {
        sourceSQL: { get: () => this.#metadata().source, enumerable: true },
        expandedSQL: { get: () => this.#metadata().expanded, enumerable: true },
      })
    }
    #assert() {
      if (this.#closed || !this.#db.isOpen) state('statement has been finalized')
    }
    #metadata() {
      this.#assert()
      if (!this.#statement) state('statement is not prepared')
      return this.#statement
    }
    async initialize() {
      this.#assert()
      const connection = opened(this.#db)
      this.#preparing ??= connection.send('prepare', this.#source).then(statement => {
        this.#statement = statement
        finalizer.register(this, { connection, id: statement.id }, this)
      })
      await this.#preparing
      return this
    }
    #set(name, value) {
      this.#assert()
      this.#flags[name] = flag(value, name)
    }
    setAllowBareNamedParameters(value) { this.#set('allowBareNamedParameters', value) }
    setAllowUnknownNamedParameters(value) { this.#set('allowUnknownNamedParameters', value) }
    setReadBigInts(value) { this.#set('readBigInts', value) }
    setReturnArrays(value) { this.#set('returnArrays', value) }
    columns() {
      return this.#metadata().columns.map(column => Object.assign(Object.create(null), column))
    }
    async #execute(mode, args) {
      await this.initialize()
      const info = this.#metadata()
      const values = []
      const flags = this.#flags
      bindings(info.parameters, args, flags, (index, value) => values.push(encode(index, value)))
      const result = await opened(this.#db).send('query', info.id, mode, values)
      info.expanded = result.expanded
      if (result.columns) info.columns = result.columns
      if (mode === 'run') {
        return {
          changes: integer(result.changes, flags.readBigInts),
          lastInsertRowid: integer(result.lastInsertRowid, flags.readBigInts),
        }
      }
      const output = result.rows.map(fields => {
        const row = flags.returnArrays ? [] : Object.create(null)
        fields.forEach((entry, i) => {
          row[flags.returnArrays ? i : info.columns[i].name] = decode(entry, flags.readBigInts)
        })
        return row
      })
      return mode === 'get' ? output[0] : output
    }
    run(...args) { return this.#execute('run', args) }
    all(...args) { return this.#execute('all', args) }
    get(...args) { return this.#execute('get', args) }
    async iterate(...args) { return rows(await this.#execute('all', args)) }
    async close() {
      this.#assert()
      this.#closed = true
      finalizer.unregister(this)
      if (this.#statement) await opened(this.#db).send('finalize', this.#statement.id)
    }
    [Symbol.dispose]() {
      if (!this.#closed && this.#db.isOpen) return this.close()
    }
  }

  class Session {
    #connection
    #id
    constructor(permission, connection, id) {
      if (permission !== token) illegal()
      kinds.set(this, 'sqliteSession')
      this.#connection = connection
      this.#id = id
    }
    #check() {
      if (!this.#connection.id) state('database is not open')
      if (!this.#id) state('session is not open')
    }
    async #extract(patch) {
      this.#check()
      const data = await this.#connection.send('changes', this.#id, patch)
      return Uint8Array.from(Buffer.from(data, 'base64'))
    }
    changeset() { return this.#extract(false) }
    patchset() { return this.#extract(true) }
    async close() {
      this.#check()
      await this.#connection.send('sessionClose', this.#id)
      this.#id = 0
    }
    [Symbol.dispose]() {
      if (this.#connection.id && this.#id) return this.close()
    }
  }

  class DatabaseSync {
    constructor(location, config) {
      let connection
      if (location === token) {
        connection = config
      } else {
        const file = fileName(location)
        const flags = connectionOptions(config)
        if (flags.open) {
          throw Object.assign(new Error('DatabaseSync requires a supported call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
        }
        connection = create(file, flags)
      }
      connections.set(this, connection)
      kinds.set(this, 'sqliteDb')
      Object.defineProperties(this, {
        isOpen: { get: () => !!connection.id, enumerable: true },
        isTransaction: { get: () => opened(this).transaction, enumerable: true },
        limits: { get: () => opened(this).limits, enumerable: true },
      })
    }
    open() { return connections.get(this).open() }
    close() { return opened(this).close() }
    [Symbol.dispose]() {
      if (this.isOpen) return this.close()
    }
    location(name = 'main') {
      const connection = opened(this)
      if (typeof name !== 'string') invalid('dbName', 'a string')
      return name === 'main' ? connection.location : null
    }
    async exec(sql) {
      if (typeof sql !== 'string') invalid('sql', 'a string')
      await opened(this).send('exec', sql)
    }
    prepare(sql, config) {
      if (typeof sql !== 'string') invalid('sql', 'a string')
      return new StatementSync(token, this, sql, config)
    }
    createTagStore(size = 1000) {
      opened(this)
      const store = new SQLTagStore(this, size)
      kinds.set(store, 'sqliteTag')
      return store
    }
    function(name, config, fn) {
      return handlers.define(opened(this), name, config, fn, false)
    }
    aggregate(name, config) {
      return handlers.define(opened(this), name, config, undefined, true)
    }
    setAuthorizer(fn) {
      return handlers.authorize(opened(this), fn)
    }
    async createSession(config = {}) {
      const connection = opened(this)
      options(config)
      for (const key of ['table', 'db']) {
        if (config[key] !== undefined && typeof config[key] !== 'string') invalid('options.' + key, 'a string')
      }
      const id = await connection.send('session', config.db ?? 'main', config.table ?? null)
      return new Session(token, connection, id)
    }
    applyChangeset(bytes, config) {
      return handlers.apply(opened(this), bytes, config)
    }
    async enableDefensive(value) {
      await opened(this).send('defensive', flag(value, 'active'))
    }
    enableLoadExtension(enabled) {
      const { flags } = opened(this)
      if (flag(enabled, 'allow') && !flags.allowExtension) {
        state('Cannot enable extension loading because it was disabled at database creation.')
      }
      if (enabled) state('extension loading is not available')
    }
    loadExtension() {
      opened(this)
      state('extension loading is not allowed')
    }
    async serialize(name = 'main') {
      const connection = opened(this)
      if (typeof name !== 'string') invalid('dbName', 'a string')
      const value = await connection.send('serialize', name)
      return Uint8Array.from(Buffer.from(value, 'base64'))
    }
    async deserialize(buffer, config = {}) {
      const connection = opened(this)
      if (!(buffer instanceof Uint8Array)) invalid('buffer', 'a Uint8Array')
      options(config)
      const { dbName = 'main' } = config
      if (typeof dbName !== 'string') invalid('options.dbName', 'a string')
      await connection.send('deserialize', dbName, Buffer.from(buffer).toString('base64'))
    }
  }
  kinds.set(DatabaseSync, 'sqliteClass')
  alternateCall(DatabaseSync, function construct(location, config) {
    const file = fileName(location)
    const Type = new.target === construct ? DatabaseSync : new.target
    const connection = create(file, connectionOptions(config))
    // 无自定义构造器的派生类在字段初始化时就应能观察到 isOpen。
    const instantiate = () => new Type(token, connection)
    if (!connection.flags.open) return instantiate()
    return connection.open().then(async () => {
      try {
        return instantiate()
      } catch (error) {
        await connection.close()
        throw error
      }
    })
  })
  alternateCall(DatabaseSync.prototype.prepare, function (...args) {
    return this.prepare(...args).initialize()
  })
  function backup(sourceDb, file, config = {}) {
    if (!connections.has(sourceDb)) invalid('sourceDb', 'an object')
    const source = opened(sourceDb)
    const name = fileName(file)
    return copy(source, new DatabaseSync(name, { open: false }), backupOptions(config))
  }
  async function copy(source, target, config, capture = false) {
    await target.open()
    const dest = opened(target)
    try {
      let step
      try {
        await dest.send('backupStart', source.id, config.source, config.target)
        do {
          step = await dest.send('backupStep', config.rate)
          if (!step.done) config.progress?.({ totalPages: step.totalPages, remainingPages: step.remainingPages })
        } while (!step.done)
      } finally {
        await dest.send('backupEnd')
      }
      return capture ? await target.serialize() : step.totalPages
    } finally {
      await target.close()
    }
  }
  return {
    api: { DatabaseSync, StatementSync, Session, constants: { ...NODE_SQLITE_CONSTANTS }, backup },
    snapshot(database, source) {
      const target = new DatabaseSync(':memory:', { open: false })
      return copy(opened(database), target, backupOptions({ source }), true)
    },
  }
}
