const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = fs.mkdtempDisposableSync(path.join(require('os').tmpdir(), 'sourcemap-'))
const enabled = process.sourceMapsEnabled
try {
  assert.throws(() => process.setSourceMapsEnabled(1), { code: 'ERR_INVALID_ARG_TYPE' })
  process.setSourceMapsEnabled(true)
  assert.equal(process.sourceMapsEnabled, true)
  const map = JSON.stringify({ version: 3, file: 'compiled.js', sources: ['source.ts'], names: [], mappings: 'AAKA' })
  const dir = root.path
  const inline = 'data:application/json;base64,' + Buffer.from(map).toString('base64')
  const source = 'module.exports = () => new Error("mapped").stack\n//# sourceMappingURL='
  fs.writeFileSync(path.join(dir, 'compiled.js'), source + inline)
  fs.writeFileSync(path.join(dir, 'other.js.map'), map)
  fs.writeFileSync(path.join(dir, 'other.js'), source + 'other.js.map')
  const stack = require(path.join(dir, 'compiled.js'))
  assert.match(stack(), /source\.ts:6:1/)
  assert.match(require(path.join(dir, 'other.js'))(), /source\.ts:6:1/)
  process.setSourceMapsEnabled(false)
  assert.equal(process.sourceMapsEnabled, false)
  assert.match(stack(), /compiled\.js:/)
} finally {
  process.setSourceMapsEnabled(enabled)
  root.remove()
}
'ok'
