const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const invoke = (name, ...args) => new Promise((resolve, reject) => {
  fs[name](...args, (error, result) => error ? reject(error) : resolve(result))
})
const mask = process.umask(0o277)
try {
  await io.writeFile('item', 'value')
  assert.equal((await io.stat('item')).mode & 0o777, 0o400)
} finally {
  process.umask(mask)
}
await invoke('chmod', 'item', '600')
await invoke('chown', 'item', -1, -1)
assert.throws(() => fs.chown('item', -2, -1, () => {}), { code: 'ERR_OUT_OF_RANGE' })
const file = await io.open('item', 'r+')
try {
  assert.equal((await file.stat()).nlink, 1)
  await io.rename('item', 'moved')
  await invoke('futimes', file.fd, new Date(400000), 401)
  assert.equal((await io.stat('moved')).mtimeMs, 401000)
  assert.equal((await file.stat({ bigint: true })).mtimeMs, 401000n)
  await invoke('fchmod', file.fd, 0o400)
  assert.equal((await io.stat('moved')).mode & 0o777, 0o400)
  await file.chmod(0o600)
  await invoke('fchown', file.fd, -1, -1)
  await file.chown(-1, -1)
  await file.utimes('500', 501)
  assert.equal((await io.stat('moved')).mtimeMs, 501000)
} finally {
  await file.close()
}
await invoke('lchmod', 'moved', 0o600)
await invoke('lutimes', 'moved', 700, 701)
assert.equal((await io.lstat('moved')).mtimeMs, 701000)
await invoke('symlink', 'moved', 'sym')
await invoke('lchown', 'sym', -1, -1)
assert.equal((await io.lstat('sym')).isSymbolicLink(), true)
assert.equal(await invoke('readlink', 'sym'), 'moved')
assert.equal((await io.readlink('sym', { encoding: 'buffer' })).toString(), 'moved')
await io.unlink('moved')
assert.equal((await io.lstat('sym')).isSymbolicLink(), true)
await io.unlink('sym')
const data = await invoke('statfs', '.')
const large = await io.statfs('.', { bigint: true })
for (const key of ['type', 'bsize', 'frsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree']) {
  assert.equal(typeof data[key], 'number')
  assert.equal(typeof large[key], 'bigint')
}
assert.ok(data.blocks > 0 && data.bfree <= data.blocks && data.bavail <= data.bfree)
assert.equal(BigInt(data.bsize), large.bsize)
await assert.rejects(io.statfs('missing'), { code: 'ENOENT' })
'ok'
