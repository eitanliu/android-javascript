const assert = require('node:assert/strict')
const { once } = require('node:events')
const prefix = 'node:'
const fs = require(prefix + 'fs')
const method = 'read' + 'File'
const key = `${method}Sync`
const file = 'indirect.txt'
const read = fs[key]
assert.equal(fs.writeFileSync.call(fs, file, 'one'), undefined)
assert.equal(read.apply(null, [file, 'utf8']), 'one')
assert.equal(Reflect.apply(fs.appendFileSync, undefined, [file, ' two']), undefined)
const bound = read.bind(null, file)
assert.equal(bound('utf8'), 'one two')
assert.equal(bound.call(null, 'utf8'), 'one two')
assert.equal(fs.readFileSync.bind(undefined, file, 'utf8')(), 'one two')
const write = fs.writeFileSync.bind(null, file)
write('new')
assert.equal(fs[key](file, 'utf8'), 'new')
assert.equal(fs[method + 'Sync'](file, 'utf8'), 'new')
assert.throws(() => read.call(null, 'missing-file'), { code: 'ENOENT' })
const shadow = { value: 42, readFileSync() { return this.value } }
assert.equal(shadow[key].bind(shadow)(), 42)

for (const sync of [true, false]) {
  let reads = 0
  const path = sync ? 'sync.log' : 'async.log'
  const settings = {
    get fd() {
      reads++
      return path
    },
    sync, minLength: 1024,
  }
  const output = new fs.Utf8Stream(settings)
  const ready = once(output, 'ready')
  if (sync) assert.ok(output.fd >= 0)
  else assert.throws(() => output.flushSync(), { code: 'ERR_INVALID_STATE' })
  await ready
  assert.equal(reads, 1)
  assert.equal(output.write('first'), true)
  assert.equal(read(path, 'utf8'), '')
  assert.equal(output.flushSync(), undefined)
  assert.equal(read(path, 'utf8'), 'first')
  assert.equal(output.write('second'), true)
  const done = once(output, 'close')
  output.end()
  await done
  assert.equal(read(path, 'utf8'), 'firstsecond')
}
'ok'
