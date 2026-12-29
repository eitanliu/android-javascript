const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
class CustomDatabase extends DatabaseSync {
  #opened = this.isOpen
  #count = 0
  prepare(sql) {
    this.#count++
    return super.prepare(sql)
  }
  snapshot() {
    return [this.#opened, this.#count]
  }
}
let calls = 0
const first = new CustomDatabase(':memory:', { get open() { calls++; return true } })
assert.ok(first instanceof CustomDatabase)
assert.equal(calls, 1)
assert.deepEqual(first.snapshot(), [true, 0])
assert.equal(first.prepare('SELECT 42 n').get().n, 42)
assert.deepEqual(first.snapshot(), [true, 1])
first.close()
const late = new CustomDatabase(':memory:', { open: false })
assert.deepEqual(late.snapshot(), [false, 0])
late.open()
assert.ok(late.isOpen)
late.close()
function useDatabase(database = new DatabaseSync(':memory:'), value) {
  if (value) return database === value
  try {
    return database.prepare('SELECT 7 AS n').get().n
  } finally {
    database.close()
  }
}
const original = Promise.resolve(null)
assert.equal(useDatabase(original, original), true)
assert.equal(useDatabase(), 7)
assert.equal(useDatabase(undefined), 7)

function values(connection, column) {
  const entry = connection.prepare('SELECT ? AS value').get(column)
  return entry.value
}
function combine(connection) {
  return values(connection, 40) + values(connection, 2)
}
const local = new DatabaseSync(':memory:')
assert.equal(combine(local), 42)
local.close()
'ok'
