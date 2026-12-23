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
