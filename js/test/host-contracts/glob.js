const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const cwd = 'project'
for (const file of ['a/entry.js', 'one.js', 'a/inner/two.js', 'b/omit.js', '.hidden/key.js', '.dot.js', 'a/note.txt']) {
  const target = join(cwd, file)
  fs.mkdirSync(require('node:path').dirname(target), { recursive: true })
  fs.writeFileSync(target, file)
}
assert.throws(() => fs.globSync(12), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.globSync('*', { cwd, exclude: 'a' }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.globSync('*', { cwd, followSymlinks: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.deepStrictEqual(fs.globSync('*', { cwd: 'absent' }), [])
assert.deepStrictEqual(fs.globSync('**', { cwd: join(cwd, 'one.js') }), ['.'])
assert.deepStrictEqual(fs.globSync('./*.js', { cwd }), ['one.js'])
assert.deepStrictEqual(fs.globSync('**/.*', { cwd }).sort(), ['.dot.js', '.hidden'])
assert.deepStrictEqual(fs.globSync('**/', { cwd }).sort(), ['.', 'a', 'a/inner', 'b'])
assert.deepStrictEqual(fs.globSync('*/', { cwd }).sort(), ['a', 'b'])
assert.deepStrictEqual(fs.globSync('a/**', { cwd }).sort(), ['a', 'a/entry.js', 'a/inner', 'a/inner/two.js', 'a/note.txt'])
assert.deepStrictEqual(fs.globSync('../*.js', { cwd: join(cwd, 'a') }), ['../one.js'])
assert.deepStrictEqual(fs.globSync(join(resolve(cwd), '*.js')), [join(resolve(cwd), 'one.js')])
const js = ['a/entry.js', 'a/inner/two.js', 'one.js']
assert.deepStrictEqual(fs.globSync(['**/*.js', '*.js'], { cwd, exclude: ['b'] }).sort(), js)
assert.deepStrictEqual(fs.globSync('**/*.js', { cwd, exclude: ['b/**'] }).sort(), js)
assert.deepStrictEqual(fs.globSync('**/*.js', { cwd, exclude: path => path === 'b' }).sort(), js)
assert.deepStrictEqual(fs.globSync('**/*.js', { cwd: pathToFileURL(resolve(cwd)), exclude: ['b/'] }).sort(), js)
const entries = fs.globSync('**/*.js', { cwd, withFileTypes: true, exclude: entry => entry.name === 'b' })
assert.ok(entries.every(entry => entry.isFile()))
assert.deepStrictEqual(entries.map(entry => join(entry.parentPath, entry.name)).sort(), js.map(file => join(cwd, file)))
const options = { cwd, exclude: ['b'] }
const results = await new Promise((resolve, reject) => {
  fs.glob('**/*.js', options, (error, rows) => error ? reject(error) : resolve(rows))
})
assert.deepStrictEqual(results.sort(), js)
const listed = []
for await (const file of fs.promises.glob('**/*.js', options)) listed.push(file)
assert.deepStrictEqual(listed.sort(), js)
fs.symlinkSync('a', join(cwd, 'link'))
assert.deepStrictEqual(fs.globSync('link/*.js', { cwd }), ['link/entry.js'])
assert.deepStrictEqual(fs.globSync('**/*.js', options).sort(), js)
const follow = { ...options, followSymlinks: true }
assert.deepStrictEqual(fs.globSync('**/*.js', follow).sort(), [...js, 'link/entry.js', 'link/inner/two.js'].sort())
fs.symlinkSync('..', join(cwd, 'a/parent'))
assert.deepStrictEqual(fs.globSync('**/*.js', follow).sort(), [...js, 'link/entry.js', 'link/inner/two.js'].sort())
'ok'
