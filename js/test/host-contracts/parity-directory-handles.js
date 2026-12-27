const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const busy = { code: 'ERR_DIR_CONCURRENT_OPERATION' }
const closed = { code: 'ERR_DIR_CLOSED', message: 'Directory handle was closed' }
const invalid = { code: 'ERR_INVALID_ARG_TYPE' }
const root = 'dir-handles'
const names = ['first', 'second', 'third']

function read(dir) {
  return new Promise((resolve, reject) => {
    let returned = false
    const result = dir.read((...args) => {
      if (args[0]) return reject(args[0])
      if (!returned || args.length !== 2 || args[0] !== null) return reject(Error('Invalid read callback'))
      resolve(args[1])
    })
    assert.equal(result, undefined)
    returned = true
  })
}

function close(dir) {
  return new Promise((resolve, reject) => {
    let returned = false
    const result = dir.close((...args) => {
      if (!returned || args.length !== 1) return reject(Error('Invalid close callback'))
      resolve(args[0])
    })
    assert.equal(result, undefined)
    returned = true
  })
}

await io.mkdir(root)
try {
  for (const name of names) await io.writeFile(path.join(root, name), name)
  // 只通过公开的 opendir 系列获取目录实例。没有句柄不能直接构造可读目录。
  assert.throws(() => new fs.Dir(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => new fs.Dir(null), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => Object.create(fs.Dir.prototype).path, { code: 'ERR_INVALID_THIS' })
  for (const size of [0, -1, 1.5, 4294967296]) {
    assert.throws(() => fs.opendirSync(root, { bufferSize: size }), { code: 'ERR_OUT_OF_RANGE' })
  }
  assert.throws(() => fs.opendirSync(root, { bufferSize: '1' }), invalid)
  await assert.rejects(io.opendir(root, { encoding: 'invalid-codec' }), {
    code: 'ERR_INVALID_ARG_VALUE', message: "The argument 'encoding' is invalid encoding. Received 'invalid-codec'",
  })
  assert.throws(() => fs.opendir(root, { signal: {} }, () => {}), invalid)
  for (const [file, code] of [[root + '/absent', 'ENOENT'], [root + '/first', 'ENOTDIR']]) {
    await assert.rejects(io.opendir(file), { code, path: file, syscall: 'opendir' })
    assert.throws(() => fs.opendirSync(file), error => error.code === code && error.syscall === 'opendir' && error.path === undefined)
  }
  const dir = await new Promise((resolve, reject) => {
    let returned = false
    const result = fs.opendir(root, { bufferSize: 2 }, (...args) => {
      if (args[0]) return reject(args[0])
      if (!returned || args.length !== 2 || args[0] !== null) return reject(Error('Invalid opendir callback'))
      resolve(args[1])
    })
    assert.equal(result, undefined)
    returned = true
  })
  assert.ok(dir instanceof fs.Dir)
  assert.equal(dir.constructor, fs.Dir)
  assert.equal(dir.path, root)
  assert.equal(dir.entries, dir[Symbol.asyncIterator])
  assert.throws(() => dir.read(null), invalid)
  assert.throws(() => dir.close(false), invalid)
  const first = dir.readSync()
  assert.ok(first instanceof fs.Dirent)
  const second = read(dir)
  // 第二项来自同一批，安排回调不锁住下一次同步读取。
  const third = dir.readSync()
  assert.deepEqual([first.name, (await second).name, third.name].sort(), names)
  assert.equal(await read(dir), null)
  assert.equal(await close(dir), null)
  assert.equal(dir.path, root)
  assert.throws(() => dir.read(() => {}), closed)
  assert.throws(() => dir.read(undefined), closed)
  assert.throws(() => dir.read(null), closed)
  assert.throws(() => dir.close(null), invalid)
  assert.throws(() => dir.closeSync(), closed)
  await assert.rejects(dir.read(), closed)
  // 已关闭时 Promise 直接拒绝。即使回调版仍需等待 nextTick，也不能把 Promise 延迟到下一轮。
  const rejected = []
  const repeated = dir.close().catch(error => {
    rejected.push(error.code)
    throw error
  })
  queueMicrotask(() => rejected.push('microtask'))
  await assert.rejects(repeated, closed)
  assert.deepEqual(rejected, ['ERR_DIR_CLOSED', 'microtask'])
  assert.equal((await close(dir)).code, 'ERR_DIR_CLOSED')
  assert.equal(dir[Symbol.dispose](), undefined)
  assert.equal(await dir[Symbol.asyncDispose](), undefined)
  const active = await fs.promises.opendir(root)
  assert.equal(active[Symbol.dispose](), undefined)
  assert.throws(() => active.readSync(), closed)

  // 每批只读一项。第一个回调中重入同步操作仍被拒绝，异步读取和关闭按提交顺序完成。
  const single = await io.opendir(root, { bufferSize: 1 })
  const order = []
  const waiting = new Promise((resolve, reject) => {
    single.read((error, entry) => {
      if (error) return reject(error)
      try {
        order.push('first')
        assert.throws(() => single.readSync(), busy)
        assert.throws(() => single.closeSync(), busy)
        resolve(entry)
      } catch (failure) {
        reject(failure)
      }
    })
  })
  assert.throws(() => single[Symbol.dispose](), busy)
  const queued = single.read().then(entry => {
    order.push('next')
    return entry
  })
  const closing = close(single).then(error => {
    order.push('closed')
    assert.equal(error, null)
  })
  const [a, b] = await Promise.all([waiting, queued, closing])
  assert.notEqual(a.name, b.name)
  assert.deepEqual(order, ['first', 'next', 'closed'])
  await assert.rejects(single.read(), closed)

  const tree = path.join(root, 'tree')
  await io.mkdir(path.join(tree, 'child'), { recursive: true })
  await io.writeFile(path.join(tree, 'child', '中文'), 'data')
  const recursive = fs.opendirSync(tree, { recursive: true, bufferSize: 1 })
  assert.equal(recursive.readSync().name, 'child')
  const item = await read(recursive)
  assert.equal(item.name, '中文')
  assert.equal(item.parentPath, path.join(tree, 'child'))
  assert.equal(recursive.readSync(), null)
  recursive.closeSync()
  const manual = fs.opendirSync(tree)
  manual.readSyncRecursive(manual.readSync())
  assert.equal(manual.readSync().name, '中文')
  manual.closeSync()

  const folder = Buffer.from(path.join(tree, 'child'))
  const raw = await io.opendir(folder, 'buffer')
  const binary = await raw.read()
  assert.equal(raw.path, folder)
  assert.equal(binary.parentPath, folder)
  assert.deepEqual(binary.name, Buffer.from('中文'))
  await raw[Symbol.asyncDispose]()
  const url = pathToFileURL(path.resolve(folder.toString()))
  const encoded = await io.opendir(url, { encoding: 'hex' })
  assert.equal(encoded.path, path.resolve(folder.toString()))
  const hex = []
  for await (const record of encoded.entries()) {
    hex.push(record.name)
    break
  }
  assert.deepEqual(hex, [Buffer.from('中文').toString('hex')])
  await assert.rejects(encoded.read(), closed)
  const walk = await io.opendir(tree, { recursive: true })
  const paths = []
  for await (const entry of walk) paths.push(path.join(entry.parentPath, entry.name))
  assert.deepEqual(paths, [path.join(tree, 'child'), path.join(tree, 'child', '中文')])
  await assert.rejects(walk.read(), closed)
} finally {
  await io.rm(root, { recursive: true, force: true })
}
'ok'
