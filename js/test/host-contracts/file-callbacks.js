const assert = require('node:assert/strict')
const fs = require('fs')
const files = ['one', 'two', 'three']
files.forEach((file, index) => {
  fs.writeFileSync(file, 'x'.repeat(index + 1))
})
const read = name => fs.readFileSync(name, 'utf8')
assert.deepStrictEqual(files.map(read), ['x', 'xx', 'xxx'])
assert.deepStrictEqual(files.filter(name => fs.statSync(name).size > 1), ['two', 'three'])
assert.equal(files.reduce((total, name) => total + fs.statSync(name).size, 0), 6)
assert.equal(files.every(name => fs.existsSync(name)), true)
assert.equal(files.some(name => fs.existsSync(name)), true)
assert.equal(files.findIndex(name => fs.statSync(name).size > 1), 1)
assert.equal(files.find(name => fs.statSync(name).size > 1), 'two')
assert.equal(files.findLast(name => fs.statSync(name).size > 1), 'three')
assert.equal(files.findLastIndex(name => fs.statSync(name).size === 1), 0)
assert.equal(files.reduceRight((text, name) => text + fs.statSync(name).size, ''), '321')
assert.deepStrictEqual(files.flatMap(name => [name, , fs.statSync(name).size]), ['one', 1, 'two', 2, 'three', 3])
assert.deepStrictEqual(Array.from(files).map(read), ['x', 'xx', 'xxx'])
const names = [...files, 'absent']
assert.deepStrictEqual(names.filter(fs.existsSync), files)
assert.equal(names.every(fs.existsSync), false)
assert.equal(names.findIndex(fs.existsSync), 0)
assert.deepStrictEqual(Array.from(new Set(names), fs.existsSync), [true, true, true, false])
assert.deepStrictEqual(Array.from({ 0: 'one', 1: 'two', length: 2 }, function (file, index) {
  return this.prefix + index + fs.readFileSync(file, 'utf8')
}, { prefix: ':' }), [':0x', ':1xx'])
const missing = fs.readFileSync.bind(fs, 'absent', 'utf8')
assert.throws(missing, { code: 'ENOENT' })
const ordered = ['three', , 'two', undefined, 'one', 'two']
const rank = (left, right) => fs.statSync(left).size - fs.statSync(right).size
assert.deepStrictEqual(ordered.toSorted(rank), ['one', 'two', 'two', 'three', undefined, undefined])
assert.equal(ordered[0], 'three')
assert.equal(ordered.sort(rank), ordered)
assert.deepStrictEqual(ordered, ['one', 'two', 'two', 'three', undefined, ,])
assert.equal(5 in ordered, false)
const stable = [{ file: 'three', id: 'a' }, { file: 'one', id: 'b' }, { file: 'three', id: 'c' }]
stable.sort((left, right) => fs.statSync(left.file).size - fs.statSync(right.file).size)
assert.deepStrictEqual(stable.map(item => item.id), ['b', 'a', 'c'])
const failed = ['two', 'absent', 'one']
assert.throws(() => failed.sort(rank), { code: 'ENOENT' })
assert.deepStrictEqual(failed, ['two', 'absent', 'one'])
const mapped = []
assert.throws(() => Array.from(failed, file => {
  mapped.push(file)
  return fs.readFileSync(file)
}), { code: 'ENOENT' })
assert.deepStrictEqual(mapped, ['two', 'absent'])
assert.deepStrictEqual(Object.keys({ one: 1, two: 2 }).map(read), ['x', 'xx'])
if (files.length) {
  var shared = require('node:fs')
}
assert.equal(shared.readFileSync('three', 'utf8'), 'xxx')
const seen = []
assert.equal(files.some(name => {
  seen.push(name)
  return fs.readFileSync(name, 'utf8') === 'xx'
}), true)
assert.deepStrictEqual(seen, ['one', 'two'])
assert.deepStrictEqual(fs.readdirSync('.').map(name => fs.statSync(name).size).sort(), [1, 2, 3])
assert.throws(() => fs.readFileSync('missing'), { code: 'ENOENT' })
assert.doesNotThrow(() => fs.readFileSync('three'))
const sparse = ['one', , 'two']
const sizes = sparse.map(file => fs.statSync(file).size)
assert.equal(1 in sizes, false)
assert.deepStrictEqual(sizes, [1, , 2])
'ok'
