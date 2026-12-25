const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')

// 验证直接构造的统计对象、时间缓存以及修改 mode 后的实时类型判断。
assert.equal(fs.Stats.length, 14)
const sample = new fs.Stats(1, 0o100600, 3, 4, 5, 6, 7, 8, 9, 10, 11.6, 12, 13, 14)
assert.equal(sample.dev, 1)
assert.equal(sample.ino, 8)
assert.equal(sample.size, 9)
assert.equal(sample.blocks, 10)
assert.equal(sample.atime.getTime(), 12)
assert.equal(sample.atime, sample.atime)
assert.ok(sample.isFile())
sample.mode = 0o040755
assert.ok(sample.isDirectory())
assert.equal(sample.isFile(), false)
assert.equal(sample instanceof fs.Dirent, false)
assert.ok(Object.keys(Object.getPrototypeOf(fs.Stats.prototype)).includes('isFile'))
const entry = new fs.Dirent('name', 1, '/root')
assert.equal(entry.name, 'name')
assert.equal(entry.parentPath, '/root')
assert.ok(entry.isFile())
assert.equal(fs.Dir.length, 3)
assert.equal(Object.getOwnPropertyDescriptor(fs.Dir.prototype, 'readSyncRecursive').enumerable, false)

// 回调参数必须在返回前验证，不提交无效文件请求。
for (const [name, length] of Object.entries({
  read: 6, write: 6, readv: 4, writev: 4, writeFile: 4, copyFile: 4, open: 4,
  access: 3, rename: 3, mkdir: 3, readFile: 3, stat: 1, ftruncate: 1, close: 1,
})) {
  assert.equal(fs[name].length, length)
  assert.equal(fs[name + 'Sync'].length, Math.max(1, length - 1))
}
for (const name of ['stat', 'lstat', 'statfs', 'access']) assert.equal(io[name].length, 1)
for (const name of ['glob', 'rm', 'rmdir', 'mkdtempDisposable']) assert.equal(io[name].length, 2)
const unreachable = () => assert.fail('callback for invalid arguments')
assert.throws(() => fs.readFile('test', { encoding: 'foo-8' }, unreachable), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => fs.open('test', 'r'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.readv(1, [null], unreachable), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.write(null, 'test', unreachable), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.access('test', 8, unreachable), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => fs.mkdir('test', { recursive: 1 }, unreachable), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.close(-1, unreachable), { code: 'ERR_OUT_OF_RANGE' })
'ok'
