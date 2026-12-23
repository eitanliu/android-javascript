const assert = require('node:assert/strict')
const fs = require('node:fs')
const { O_RDWR, O_CREAT, O_EXCL, O_APPEND } = fs.constants
const fd = fs.openSync('log', O_RDWR | O_CREAT | O_EXCL, 0o600)
try {
  fs.writeSync(fd, 'old')
  const initial = fs.fstatSync(fd)
  const details = fs.fstatSync(fd, { bigint: true })
  const byName = fs.statSync('log', { bigint: true })
  for (const key of ['ino', 'dev', 'rdev', 'blksize', 'blocks', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'atimeNs']) {
    assert.equal(typeof details[key], 'bigint')
    assert.equal(details[key], byName[key])
  }
  assert.equal(initial.mtime.getTime(), Math.round(initial.mtimeMs))
  assert.equal(details.mtimeMs, details.mtimeNs / 1000000n)
  assert.equal(details.mtime.getTime(), Number(details.mtimeMs))
  fs.unlinkSync('log')
  fs.writeFileSync('log', 'replacement', { mode: 0o600 })
  fs.futimesSync(fd, 10, 11)
  fs.fchmodSync(fd, 0o400)
  fs.fchownSync(fd, -1, -1)
  const previous = fs.fstatSync(fd)
  const current = fs.statSync('log')
  assert.equal(previous.ino, initial.ino)
  assert.notEqual(current.ino, previous.ino)
  assert.equal(previous.nlink, 0)
  assert.equal(previous.mtimeMs, 11000)
  assert.equal(previous.mode & 0o777, 0o400)
  assert.equal(current.mode & 0o777, 0o600)
  assert.equal(fs.readFileSync('log', 'utf8'), 'replacement')
  const data = Buffer.alloc(3)
  assert.equal(fs.readSync(fd, data, 0, 3, 0), 3)
  assert.equal(data.toString(), 'old')
} finally {
  fs.closeSync(fd)
}
const handle = await fs.promises.open('log', O_RDWR | O_APPEND)
try {
  assert.equal(await fs.promises.readFile(handle, 'utf8'), 'replacement')
  await fs.promises.appendFile(handle, '!')
  assert.equal(await fs.promises.readFile('log', 'utf8'), 'replacement!')
  await fs.promises.writeFile(handle, '?')
  assert.equal(await fs.promises.readFile('log', { encoding: 'utf8', flag: 'r+' }), 'replacement!?')
} finally {
  await handle.close()
}
const invoke = (name, ...args) => new Promise((resolve, reject) => {
  fs[name](...args, (error, result) => error ? reject(error) : resolve(result))
})
const shared = fs.openSync('log', 'r+')
try {
  const buffer = Buffer.alloc(3)
  assert.equal(fs.readSync(shared, buffer, { position: 2n }), 3)
  assert.equal(buffer.toString(), 'pla')
  assert.equal(fs.readSync(shared, buffer, { position: 0x100000000 }), 0)
  assert.throws(() => fs.readSync(shared, buffer, { position: -2 }), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => fs.writeSync(shared, buffer, 1, 4), { code: 'ERR_OUT_OF_RANGE' })
  await invoke('writeFile', shared, 'ab')
  await invoke('appendFile', shared, 'cd')
  assert.equal(await invoke('readFile', shared, 'utf8'), 'acement!?')
  assert.equal(fs.readFileSync('log', 'utf8'), 'abcdacement!?')
  assert.equal(fs.fstatSync(shared).size, 13)
} finally {
  fs.closeSync(shared)
}
assert.throws(() => fs.openSync('log', 'invalid'), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => fs.openSync('log', 1.2), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => fs.openSync('missing', 'r'), { code: 'ENOENT', path: 'missing' })
'ok'
