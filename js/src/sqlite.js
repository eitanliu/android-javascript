import path from 'path-browserify'
import { alternateCall } from './host-sync'
import { callbacks } from './sqlite/callbacks'
import {
  SQLTagStore, bindings, connectionOptions, fileName, flag, illegal, int64, integer, invalid, options,
  outOfRange, state, statementFlags,
} from './sqlite/values'

const token = Symbol()
const connections = new WeakMap()
const kinds = new WeakMap()
export const sqliteKind = value => kinds.get(value)
const limitNames = [
  'length', 'sqlLength', 'column', 'exprDepth', 'compoundSelect', 'vdbeOp', 'functionArg',
  'attach', 'likePatternLength', 'variableNumber', 'triggerDepth',
]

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

function reply(data) {
  if (data.error === undefined) return data
  const { code = 'ERR_SQLITE_ERROR', errcode, errstr } = data
  const Type = code === 'ERR_INVALID_ARG_VALUE' ? TypeError : Error
  throw Object.assign(new Type(data.error), { code, errcode, errstr })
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

export function sqliteModule(request, system, fs) {
  const handlers = callbacks(request)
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
    constructor(location, config, permission) {
      const file = fileName(location)
      const flags = connectionOptions(config)
      let tail = Promise.resolve()
      const connection = {
        file, flags, id: 0, transaction: false, limits: {}, references: new Map(),
        send(action, ...args) {
          const id = connection.id
          const operation = tail.then(async () => {
            const result = reply(await handlers.send([action, id, ...args]))
            connection.transaction = !!result.transaction
            if (result.image != null) fs.writeFileSync(connection.location, Buffer.from(result.image, 'base64'))
            return result.value
          })
          tail = operation.catch(() => {})
          return operation
        },
      }
      connections.set(this, connection)
      kinds.set(this, 'sqliteDb')
      Object.defineProperties(this, {
        isOpen: { get: () => !!connection.id, enumerable: true },
        isTransaction: { get: () => opened(this).transaction, enumerable: true },
        limits: { get: () => opened(this).limits, enumerable: true },
      })
      if (flags.open && permission !== token) {
        throw Object.assign(new Error('DatabaseSync requires a supported call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
      }
    }
    async open() {
      const connection = connections.get(this)
      if (connection.id) state('database is already open')
      const { file, flags } = connection
      const limits = limitNames.map(name => flags.limits[name] ?? null)
      let name = ':memory:'
      if (file && file !== ':memory:') {
        const relative = file.startsWith('/') ? file.slice(1) : process.cwd().slice(1) + '/' + file
        const normalized = path.normalize(relative.replace(/^\/+/, ''))
        if (normalized === '..' || normalized.startsWith('../')) {
          reply({ error: 'unable to open database file', errcode: 14, errstr: 'unable to open database file' })
        }
        name = '/' + normalized
      }
      let image
      if (system.memoryFileSystem && name !== ':memory:') {
        try {
          if (!flags.readOnly && !fs.existsSync(name)) fs.writeFileSync(name, new Uint8Array(), { flag: 'wx' })
          image = fs.readFileSync(name).toString('base64')
        } catch {
          reply({ error: 'unable to open database file', errcode: 14, errstr: 'unable to open database file' })
        }
      }
      const data = reply(await request('sqlite', ['open', name, flags, limits, image]).promise)
      connection.id = data.id
      connection.location = name === ':memory:' ? null : name
      connection.limits = Object.create(Object.prototype)
      limitNames.forEach((key, i) => Object.defineProperty(connection.limits, key, {
        enumerable: true, get: () => data.limits[i],
        set(value) {
          if (!Number.isInteger(value)) invalid(key, 'an integer')
          data.limits[i] = value
          connection.send('limit', i, value).catch(error => process.emitWarning(error))
        },
      }))
    }
    async close() {
      const connection = opened(this)
      await connection.send('close')
      for (const id of connection.references.values()) handlers.remove(id)
      connection.references.clear()
      connection.id = 0
      connection.transaction = false
    }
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
      if (flag(enabled, 'allow')) state('extension loading is not allowed')
    }
    loadExtension() { state('extension loading is not allowed') }
    async serialize(name = 'main') {
      const value = await opened(this).send('serialize', name)
      return Uint8Array.from(Buffer.from(value, 'base64'))
    }
    async deserialize(buffer, config = {}) {
      if (!(buffer instanceof Uint8Array)) invalid('buffer', 'a Uint8Array')
      await opened(this).send('deserialize', config.dbName ?? 'main', Buffer.from(buffer).toString('base64'))
    }
  }
  alternateCall(DatabaseSync, function (file, config) {
    const database = new DatabaseSync(file, config, token)
    if (!connections.get(database).flags.open) return database
    return database.open().then(() => database)
  })
  alternateCall(DatabaseSync.prototype.prepare, function (...args) {
    return this.prepare(...args).initialize()
  })
  function backup(sourceDb, file, config = {}) {
    if (!connections.has(sourceDb)) invalid('sourceDb', 'an object')
    const source = opened(sourceDb)
    const target = new DatabaseSync(file, { open: false })
    options(config)
    const rate = config.rate === undefined ? 100 : config.rate
    if (!Number.isInteger(rate) || rate <= 0) outOfRange('The "options.rate" argument must be a positive integer.')
    for (const key of ['source', 'target']) {
      if (config[key] !== undefined && typeof config[key] !== 'string') invalid('options.' + key, 'a string')
    }
    if (config.progress !== undefined && typeof config.progress !== 'function') invalid('options.progress', 'a function')
    return copy(source, target, config, rate)
  }
  async function copy(source, target, config, rate) {
    await target.open()
    const dest = opened(target)
    try {
      await dest.send('backupStart', source.id, config.source ?? 'main', config.target ?? 'main')
      while (true) {
        const { done, totalPages, remainingPages } = await dest.send('backupStep', rate)
        if (done) return totalPages
        config.progress?.({ totalPages, remainingPages })
      }
    } finally {
      try {
        await dest.send('backupEnd')
      } finally {
        await target.close()
      }
    }
  }
  return { DatabaseSync, StatementSync, Session, constants: { ...NODE_SQLITE_CONSTANTS }, backup }
}
