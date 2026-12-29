const assert = require('node:assert/strict')
const { DatabaseSync, Session, constants: C } = require('node:sqlite')
assert.throws(() => new Session(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
const schema = 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE skip (id INTEGER PRIMARY KEY)'
const source = new DatabaseSync(':memory:')
const target = new DatabaseSync(':memory:')
source.exec(schema)
target.exec(schema)
const session = source.createSession()
assert.ok(session instanceof Session)
assert.equal(session.changeset().byteLength, 0)
source.exec("INSERT INTO t VALUES (1, 'first'), (2, 'second'); INSERT INTO skip VALUES(7)")
const changes = session.changeset()
const patch = session.patchset()
assert.ok(changes instanceof Uint8Array && changes.length > 0 && patch.length > 0)
assert.equal(target.applyChangeset(changes, { filter: name => name === 't' }), true)
assert.equal(target.prepare('SELECT count(*) n FROM skip').get().n, 0)
assert.equal(target.prepare('SELECT count(*) n FROM t').get().n, 2)
assert.equal(target.applyChangeset(changes), false)
target.exec("UPDATE t SET v='modified' WHERE id=1")
const conflicts = []
assert.equal(target.applyChangeset(patch, {
  onConflict(reason) {
    conflicts.push(reason)
    return C.SQLITE_CHANGESET_REPLACE
  },
}), true)
assert.deepEqual(conflicts, [C.SQLITE_CHANGESET_CONFLICT, C.SQLITE_CHANGESET_CONFLICT])
assert.equal(target.prepare('SELECT v FROM t WHERE id=1').get().v, 'first')
assert.throws(() => target.applyChangeset(changes, { onConflict: () => { throw Error('abort changes') } }),
  { message: 'abort changes' })
session.close()
assert.throws(() => session.patchset(), { code: 'ERR_INVALID_STATE' })
const selected = source.createSession({ table: 't' })
source.exec("DELETE FROM t WHERE id=2; INSERT INTO skip VALUES(8)")
assert.equal(target.applyChangeset(selected.changeset()), true)
assert.equal(target.prepare('SELECT count(*) n FROM t').get().n, 1)
assert.equal(target.prepare('SELECT count(*) n FROM skip').get().n, 1)
selected[Symbol.dispose]()
target.close()
source.close()
'ok'
