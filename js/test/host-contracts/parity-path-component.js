const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = fs.promises
await io.writeFile('my　dir', 'regular file')
await io.mkdir('my dir')
await io.writeFile('my dir/note', 'unchanged')
await io.symlink('my　dir', 'alias')
for (const path of ['my　dir/note', 'alias/note']) {
  for (const operation of ['access', 'stat', 'lstat', 'realpath', 'readFile', 'readdir', 'open']) {
    await assert.rejects(io[operation](path), { code: 'ENOTDIR' })
  }
  assert.throws(() => fs.statSync(path), { code: 'ENOTDIR' })
  await assert.rejects(io.writeFile(path, 'blocked'), { code: 'ENOTDIR' })
}
await assert.rejects(io.stat('missing/note'), { code: 'ENOENT' })
assert.equal(await io.readFile('my dir/note', 'utf8'), 'unchanged')
'ok'
