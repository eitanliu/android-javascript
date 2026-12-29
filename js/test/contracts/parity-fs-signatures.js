const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const namespace = await import('node:fs')
// 复制标记只从 constants 读取，保留回调、Promise 及 ESM 入口对同一常量表的引用。
for (const key of ['COPYFILE_EXCL', 'COPYFILE_FICLONE', 'COPYFILE_FICLONE_FORCE']) {
  assert.equal(key in fs, false)
  assert.equal(key in namespace, false)
  assert.ok(fs.constants[key] > 0)
  assert.equal(io.constants[key], fs.constants[key])
  assert.equal(namespace.constants[key], fs.constants[key])
}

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

// 空路径没有对应文件。错误异步到达，即便在内存卷里也不能把它解释为根目录。
for (const input of ['', Buffer.alloc(0)]) {
  assert.equal(await new Promise(resolve => fs.exists(input, resolve)), false)
  for (const name of ['access', 'readFile', 'open', 'mkdir']) {
    let afterMicrotask = false
    const args = await new Promise(resolve => {
      fs[name](input, (...values) => resolve([afterMicrotask, ...values]))
      queueMicrotask(() => { afterMicrotask = true })
    })
    assert.equal(args.length, 2)
    assert.equal(args[0], true)
    assert.equal(args[1].code, 'ENOENT')
    assert.equal(args[1].errno, -2)
    assert.equal(args[1].path, '')
    assert.equal(args[1].syscall, name === 'readFile' ? 'open' : name)
  }
}

// 预中止的路径读取和空向量读取同步完成，不提交任何文件请求。
const signal = AbortSignal.abort('stop')
let aborted
fs.readFile('', { signal }, error => { aborted = error })
assert.equal(aborted.code, 'ABORT_ERR')
assert.equal(aborted.cause, signal.reason)
const buffers = []
let vector
fs.readv(0x7fffffff, buffers, (...values) => { vector = values })
assert.equal(vector[0].code, 'EINVAL')
assert.equal(vector[0].syscall, 'read')
assert.equal(vector[1], 0)
assert.equal(vector[2], buffers)
assert.throws(() => fs.open('', 'wrong', unreachable), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => fs.readFile('', { signal: {} }, unreachable), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.readFile('', { buffer: {} }, unreachable), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fs.mkdir('', { mode: -1 }, unreachable), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => fs.write(0x7fffffff, Buffer.alloc(1), { length: 2 }, unreachable), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => fs.write(0x7fffffff, 'f', null, 'hex', unreachable), { code: 'ERR_INVALID_ARG_VALUE' })
'ok'
