const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const call = (name, ...args) => new Promise((resolve, reject) => {
  fs[name](...args, (error, ...values) => error ? reject(error) : resolve(values))
})

// 文件描述符既支持位置参数，也支持对象形式。回调返回原视图，不能用内部临时缓冲区替代。
const [fd] = await call('open', 'overloads.bin', 'w+')
try {
  assert.deepEqual(await call('write', fd, '41424344', 0, 'hex'), [4, '41424344'])
  const out = Buffer.alloc(6, 46)
  const [count, same] = await call('read', fd, { buffer: out, offset: 1, length: 4, position: 0 })
  assert.equal(count, 4)
  assert.equal(same, out)
  assert.equal(out.toString(), '.ABCD.')
  const buffers = [Buffer.alloc(2), Buffer.alloc(1)]
  const [read, original] = await call('readv', fd, buffers, 1)
  assert.equal(read, 3)
  assert.equal(original, buffers)
  assert.equal(Buffer.concat(buffers).toString(), 'BCD')
  const [stat] = await call('fstat', fd)
  assert.ok(stat instanceof fs.Stats)
  assert.equal(stat.size, 4)
  assert.equal((await call('fstat', fd, { bigint: true }))[0].size, 4n)
  await call('ftruncate', fd)
  assert.equal((await io.stat('overloads.bin')).size, 0)
} finally {
  await call('close', fd)
  await io.unlink('overloads.bin')
}
assert.equal(await io.stat('overloads.bin', { throwIfNoEntry: false }), undefined)
assert.equal((await call('stat', 'overloads.bin', { throwIfNoEntry: false }))[0], undefined)
'ok'
