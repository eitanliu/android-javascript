import { bindings, flag, illegal, int64, integer, invalid, invalidValue, options, state, statementFlags } from './values'
import { check } from './engine'

const token = Symbol()
const cleanup = new FinalizationRegistry(record => record.close())
const stepResult = (done, value) => Object.assign(Object.create(null), { done, value })

function bind(c, pointer, index, value) {
  if (value === null) return c.sqlite3_bind_null(pointer, index)
  if (typeof value === 'string') return c.sqlite3_bind_text(pointer, index, value, -1, c.SQLITE_TRANSIENT)
  if (typeof value === 'number') return c.sqlite3_bind_double(pointer, index, value)
  if (typeof value === 'boolean') return c.sqlite3_bind_int(pointer, index, Number(value))
  if (typeof value === 'bigint') return c.sqlite3_bind_int64(pointer, index, int64(value))
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    return c.sqlite3_bind_blob(pointer, index, bytes, bytes.length, c.SQLITE_TRANSIENT)
  }
  throw Object.assign(new TypeError('Provided value cannot be bound to SQLite parameter ' + index + '.'), {
    code: 'ERR_INVALID_ARG_TYPE',
  })
}

function column(sqlite, pointer, index, big) {
  const { capi: c, wasm } = sqlite
  switch (c.sqlite3_column_type(pointer, index)) {
    case c.SQLITE_INTEGER: return integer(c.sqlite3_column_int64(pointer, index), big)
    case c.SQLITE_FLOAT: return c.sqlite3_column_double(pointer, index)
    case c.SQLITE_TEXT: return c.sqlite3_column_text(pointer, index)
    case c.SQLITE_BLOB: {
      const start = c.sqlite3_column_blob(pointer, index)
      return wasm.heap8u().slice(start, start + c.sqlite3_column_bytes(pointer, index))
    }
    default: return null
  }
}

// sqlite3_step 在授权器更换后会自动重新编译已有语句，沿用本次授权结果。
function step(record) {
  const { c, pointer, connection } = record
  if (record.encoding === undefined) return c.sqlite3_step(pointer)
  const previous = connection.preparing
  connection.preparing = record
  try {
    return c.sqlite3_step(pointer)
  } finally {
    connection.preparing = previous
  }
}

// 在 JS 迭代结束和异常路径都复位语句，避免只读一行后仍然持有事务。
export class StatementSync {
  #record
  #flags
  #names
  #iterator
  #encodingRead

  constructor(permission, record, flags) {
    if (permission !== token) illegal()
    this.#record = record
    this.#flags = flags
    const { c, pointer } = record
    this.#names = Array.from({ length: c.sqlite3_bind_parameter_count(pointer) },
      (_, i) => c.sqlite3_bind_parameter_name(pointer, i + 1))
    Object.defineProperties(this, {
      sourceSQL: { get: () => c.sqlite3_sql(this.#handle()), enumerable: true },
      expandedSQL: { get: () => c.sqlite3_expanded_sql(this.#handle()), enumerable: true },
    })
    cleanup.register(this, record, record)
  }

  #handle() {
    if (!this.#record.pointer) state('statement has been finalized')
    return this.#record.pointer
  }
  #set(key, value) {
    this.#handle()
    this.#flags[key] = flag(value, key)
  }
  setAllowBareNamedParameters(value) { this.#set('allowBareNamedParameters', value) }
  setAllowUnknownNamedParameters(value) { this.#set('allowUnknownNamedParameters', value) }
  setReadBigInts(value) { this.#set('readBigInts', value) }
  setReturnArrays(value) { this.#set('returnArrays', value) }

  columns() {
    const p = this.#handle()
    const { c } = this.#record
    if (this.#record.encoding) {
      return [Object.assign(Object.create(null), { column: null, database: null, name: 'encoding', table: null, type: null })]
    }
    return Array.from({ length: c.sqlite3_column_count(p) }, (_, i) => Object.assign(Object.create(null), {
      column: c.sqlite3_column_origin_name(p, i),
      database: c.sqlite3_column_database_name(p, i),
      name: c.sqlite3_column_name(p, i),
      table: c.sqlite3_column_table_name(p, i),
      type: c.sqlite3_column_decltype(p, i),
    }))
  }
  #bind(args) {
    const p = this.#handle()
    const { c, db, sqlite } = this.#record
    this.#iterator = undefined
    this.#encodingRead = false
    c.sqlite3_reset(p)
    check(sqlite, db, c.sqlite3_clear_bindings(p))
    bindings(this.#names, args, this.#flags, (index, value) => {
      const rc = bind(c, p, index, value)
      check(sqlite, db, rc, rc === c.SQLITE_RANGE ? c.sqlite3_errstr(rc) : undefined)
    })
    return p
  }
  #next() {
    const { c, db, sqlite } = this.#record
    const p = this.#handle()
    if (this.#encodingRead) return
    const rc = step(this.#record)
    check(sqlite, db, rc)
    if (this.#record.encoding && rc === c.SQLITE_DONE) {
      this.#encodingRead = true
      return this.#flags.returnArrays ? ['UTF-8'] : Object.assign(Object.create(null), { encoding: 'UTF-8' })
    }
    if (rc === c.SQLITE_DONE) return
    const row = this.#flags.returnArrays ? [] : Object.create(null)
    for (let i = 0; i < c.sqlite3_column_count(p); i++) {
      const key = this.#flags.returnArrays ? i : c.sqlite3_column_name(p, i)
      row[key] = column(sqlite, p, i, this.#flags.readBigInts)
    }
    return row
  }
  #reset(p) {
    if (!this.#record.pointer) return
    this.#record.c.sqlite3_reset(p)
    this.#record.commit()
  }
  run(...params) {
    const p = this.#bind(params)
    const { c, db, sqlite } = this.#record
    try {
      check(sqlite, db, step(this.#record))
    } finally {
      this.#reset(p)
    }
    const big = this.#flags.readBigInts
    return { changes: integer(c.sqlite3_changes64(db), big), lastInsertRowid: integer(c.sqlite3_last_insert_rowid(db), big) }
  }
  get(...params) {
    const p = this.#bind(params)
    try {
      return this.#next()
    } finally {
      this.#reset(p)
    }
  }
  all(...params) {
    return Array.from(this.iterate(...params))
  }
  iterate(...params) {
    const p = this.#bind(params)
    const statement = this
    const iterator = {
      [Symbol.iterator]() { return this },
      next() {
        if (statement.#iterator !== iterator) return stepResult(true, null)
        try {
          const row = statement.#next()
          return row === undefined ? this.return() : stepResult(false, row)
        } catch (error) {
          this.return()
          throw error
        }
      },
      return() {
        if (statement.#iterator === iterator) {
          statement.#iterator = undefined
          statement.#reset(p)
        }
        return stepResult(true, null)
      },
    }
    this.#iterator = iterator
    return iterator
  }
  close() {
    this.#handle()
    cleanup.unregister(this.#record)
    this.#record.close()
  }
  [Symbol.dispose]() {
    if (this.#record.pointer) this.close()
  }
}

export function prepare(connection, sql, settings) {
  if (typeof sql !== 'string') invalid('sql', 'a string')
  const { sqlite, db, handles, flags } = connection
  const { capi: c, wasm } = sqlite
  const defaults = Object.fromEntries(Object.keys(statementFlags).map(key => [key, flags[key]]))
  const config = options(settings, defaults)
  const out = wasm.allocPtr()
  const previous = connection.preparing
  const statement = {}
  connection.preparing = statement
  try {
    check(sqlite, db, c.sqlite3_prepare_v2(db, sql, -1, out, 0))
    const pointer = wasm.peekPtr(out)
    if (!pointer) invalidValue('The SQL query contains no statements.')
    const record = {
      c, db, sqlite, pointer, connection, commit: connection.commit,
      encoding: c.sqlite3_column_count(pointer) === 0 ? statement.encoding : undefined,
      close() {
        if (!this.pointer) return
        c.sqlite3_finalize(this.pointer)
        this.pointer = 0
        handles.delete(this)
      },
    }
    handles.add(record)
    return new StatementSync(token, record, config)
  } finally {
    connection.preparing = previous
    wasm.dealloc(out)
  }
}
