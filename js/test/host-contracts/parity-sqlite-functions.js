const assert = require('node:assert/strict')
const { DatabaseSync, constants: C } = require('node:sqlite')
for (const value of [null, '1', 1.5, Infinity, 2147483648]) {
  assert.throws(() => new DatabaseSync(':memory:', { open: false, limits: { column: value } }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new DatabaseSync(':memory:', { timeout: value }), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.throws(() => new DatabaseSync(':memory:', { limits: { column: -1 } }), { code: 'ERR_OUT_OF_RANGE' })
const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true, limits: { column: 16 } })
assert.equal(db.limits.column, 16)
const limits = db.limits
assert.throws(() => { limits.column = -1 }, { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => { limits.column = 2.5 }, { code: 'ERR_INVALID_ARG_TYPE' })
limits.column = Infinity
const maximum = limits.column
assert.ok(maximum > 16 && maximum < Infinity)
limits.column = 2147483647
assert.equal(limits.column, maximum)
db.close()
assert.throws(() => limits.column, { code: 'ERR_INVALID_STATE' })
db.open()
assert.equal(db.limits, limits)
assert.equal(db.limits.column, 16)
db.limits.column = 32
assert.equal(db.limits.column, 32)
assert.equal(db.prepare('SELECT "literal" AS v').get().v, 'literal')
db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT, value INTEGER)')
db.exec("INSERT INTO items VALUES(1, 'a', 3), (2, 'a', 6), (3, 'b', 7)")
db.function('kind', { useBigIntArguments: true }, value => typeof value)
const types = db.prepare('SELECT kind(4) i, kind(4.0) r, kind(NULL) n, kind(?) s').get('hello')
assert.deepEqual({ ...types }, { i: 'bigint', r: 'number', n: 'object', s: 'string' })
db.function('times', { deterministic: true }, (x, y) => x * y)
assert.equal(db.prepare('SELECT times(6, 7) v').get().v, 42)
assert.equal(db.prepare('SELECT typeof(times(6, 7)) t').get().t, 'real')
db.function('blob_view', () => Uint8Array.of(1, 127, 2).subarray(1, 2))
assert.deepEqual(db.prepare('SELECT blob_view() v').get().v, Uint8Array.of(127))
db.function('twice', n => n * 2)
db.function('twice', n => n + n)
assert.equal(db.prepare('SELECT twice(21) v').get().v, 42)
db.function('explode', () => { throw new TypeError('callback failure') })
assert.throws(() => db.prepare('SELECT explode()').get(), { name: 'TypeError', message: 'callback failure' })
db.aggregate('sumjs', {
  start: () => 0, step: (sum, n) => sum + n, inverse: (sum, n) => sum - n,
})
const rows = db.prepare('SELECT sumjs(value) OVER (ORDER BY id ROWS 1 PRECEDING) total FROM items').all()
assert.deepEqual(rows.map(row => row.total), [3, 9, 13])
db.aggregate('grouped', {
  start: () => [], step: (list, v) => list.concat(v), result: list => list.join(','),
})
assert.deepEqual(db.prepare('SELECT grouped(value) v FROM items GROUP BY category ORDER BY category').all()
  .map(item => item.v), ['3,6', '7'])
const events = []
db.setAuthorizer((action, table, column, database, cause) => {
  events.push([action, table, column, database, cause])
  if (action === C.SQLITE_DROP_TABLE) return C.SQLITE_DENY
  if (action === C.SQLITE_READ && column === 'category') return C.SQLITE_IGNORE
  return C.SQLITE_OK
})
assert.equal(db.prepare('SELECT category FROM items').get().category, null)
assert.ok(events.some(([code, name, field, schema, trigger]) =>
  code === C.SQLITE_READ && name === 'items' && field === 'category' && schema === 'main' && trigger === null))
assert.throws(() => db.exec('DROP TABLE items'), { code: 'ERR_SQLITE_ERROR', errcode: 23 })
db.setAuthorizer(null)
assert.equal(db.prepare('SELECT category FROM items WHERE id=1').get().category, 'a')
assert.throws(() => db.enableLoadExtension(true), { code: 'ERR_INVALID_STATE' })
db.enableDefensive(true)
db.close()
'ok'
