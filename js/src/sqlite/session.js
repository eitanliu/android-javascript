import { check } from './engine'
import { illegal, invalid, options, state } from './values'

const token = Symbol()
const cleanup = new FinalizationRegistry(record => record.close())

export class Session {
  #record
  constructor(permission, record) {
    if (permission !== token) illegal()
    this.#record = record
    cleanup.register(this, record, record)
  }
  #open() {
    if (!this.#record.connection.db) state('database is not open')
    if (!this.#record.pointer) state('session is not open')
    return this.#record
  }
  #extract(method) {
    const { connection, pointer } = this.#open()
    const { db, sqlite } = connection
    const { capi: c, wasm } = sqlite
    return wasm.scopedAllocCall(() => {
      const data = wasm.scopedAllocPtr()
      const size = wasm.scopedAllocPtr()
      check(sqlite, db, c[method](pointer, size, data))
      const start = wasm.peekPtr(data)
      try {
        return wasm.heap8u().slice(start, start + wasm.peek32(size))
      } finally {
        c.sqlite3_free(start)
      }
    })
  }
  changeset() { return this.#extract('sqlite3session_changeset') }
  patchset() { return this.#extract('sqlite3session_patchset') }
  close() {
    const record = this.#open()
    cleanup.unregister(record)
    record.close()
  }
  [Symbol.dispose]() {
    if (this.#record.pointer) this.close()
  }
}

export function createSession(connection, config = {}) {
  options(config)
  const { db, sqlite, handles } = connection
  const { capi: c, wasm } = sqlite
  for (const key of ['table', 'db']) {
    if (config[key] !== undefined && typeof config[key] !== 'string') invalid('options.' + key, 'a string')
  }
  const output = wasm.allocPtr()
  try {
    check(sqlite, db, c.sqlite3session_create(db, config.db ?? 'main', output))
    const pointer = wasm.peekPtr(output)
    const record = {
      pointer, connection,
      close() {
        if (!this.pointer) return
        c.sqlite3session_delete(this.pointer)
        this.pointer = 0
        handles.delete(this)
      },
    }
    const rc = c.sqlite3session_attach(pointer, config.table ?? 0)
    if (rc) record.close()
    check(sqlite, db, rc)
    handles.add(record)
    return new Session(token, record)
  } finally {
    wasm.dealloc(output)
  }
}

export function applyChangeset(connection, bytes, config = {}) {
  if (!(bytes instanceof Uint8Array)) invalid('changeset', 'a Uint8Array')
  options(config)
  const { db, sqlite } = connection
  const { capi: c, wasm } = sqlite
  for (const key of ['filter', 'onConflict']) {
    if (config[key] !== undefined && typeof config[key] !== 'function') invalid('options.' + key, 'a function')
  }
  let failure
  function filter(_, name) {
    try {
      return +!!config.filter(name)
    } catch (error) {
      failure = { error }
      return 0
    }
  }
  function conflict(_, reason) {
    try {
      if (!config.onConflict) return c.SQLITE_CHANGESET_ABORT
      const resolution = config.onConflict(reason)
      return Number.isInteger(resolution) ? resolution : -1
    } catch (error) {
      failure = { error }
      return c.SQLITE_CHANGESET_ABORT
    }
  }
  const data = wasm.allocFromTypedArray(bytes)
  try {
    const rc = c.sqlite3changeset_apply(db, bytes.length, data, config.filter ? filter : 0, conflict, 0)
    if (failure) throw failure.error
    if (rc === c.SQLITE_ABORT) return false
    check(sqlite, null, rc)
    return true
  } finally {
    wasm.dealloc(data)
  }
}
