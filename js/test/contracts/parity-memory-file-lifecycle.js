const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const path = require('node:path')
const call = (fn, ...args) => new Promise((resolve, reject) => {
  fn(...args, (error, value) => error ? reject(error) : resolve(value))
})

// 类型判断取当前 mode。通过统计对象覆盖设备类型，不需要打开设备或创建系统管道。
const kinds = { isBlockDevice: 0o060000, isCharacterDevice: 0o020000, isFIFO: 0o010000, isSocket: 0o140000 }
const sample = new fs.Stats()
for (const [kind, mode] of Object.entries(kinds)) {
  sample.mode = mode | 0o640
  for (const key of Object.keys(kinds)) assert.equal(sample[key](), key === kind)
}
assert.throws(() => new fs.Dir(), { code: 'ERR_MISSING_ARGS' })

// 每例独立工作目录。只访问自己创建的文件和相对软链接，身份操作固定为文件当前的用户和组。
const root = fs.mkdtempSync('files-')
assert.equal(fs.statSync(root).isDirectory(), true)
try {
  const folder = await call(fs.mkdtemp, root + '/part-')
  const file = folder + '/data'
  await call(fs.appendFile, file, 'ab')
  await call(fs.appendFile, file, 'cd')
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcd')
  const { uid, gid } = fs.statSync(file)
  const ownership = stat => assert.deepEqual([stat.uid, stat.gid], [uid, gid])
  await call(fs.chown, file, uid, gid)
  ownership(fs.statSync(file))
  fs.chownSync(file, uid, gid)
  ownership(fs.statSync(file))
  await call(fs.chmod, file, 0o600)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  fs.chmodSync(file, 0o640)
  assert.equal(fs.statSync(file).mode & 0o777, 0o640)

  const fd = fs.openSync(file, 'r+')
  try {
    await call(fs.fchown, fd, uid, gid)
    ownership(fs.fstatSync(fd))
    fs.fchownSync(fd, uid, gid)
    ownership(fs.fstatSync(fd))
    await call(fs.fchmod, fd, 0o600)
    assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600)
    fs.fchmodSync(fd, 0o640)
    assert.equal(fs.fstatSync(fd).mode & 0o777, 0o640)
    assert.equal(await call(fs.writev, fd, [Buffer.from('ef'), Buffer.from('gh')], 4), 4)
    assert.equal(await call(fs.fdatasync, fd), undefined)
    assert.equal(fs.fdatasyncSync(fd), undefined)
    assert.equal(await call(fs.fsync, fd), undefined)
    assert.equal(fs.fsyncSync(fd), undefined)
    assert.equal(fs.readFileSync(file, 'utf8'), 'abcdefgh')
    await call(fs.futimes, fd, 200, 300)
    assert.equal(fs.fstatSync(fd).mtimeMs, 300000)
  } finally {
    fs.closeSync(fd)
  }
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' })
  await call(fs.truncate, file, 3)
  assert.equal(fs.readFileSync(file, 'utf8'), 'abc')
  await call(fs.utimes, file, 400, 500)
  assert.equal(fs.statSync(file).mtimeMs, 500000)

  // 读目录的递归入口需要把子目录条目追加到当前游标。
  const dir = fs.opendirSync(root)
  try {
    const entry = dir.readSync()
    assert.equal(entry.name, path.basename(folder))
    dir.readSyncRecursive(entry)
    assert.equal(dir.readSync().name, 'data')
    assert.equal(dir.readSync(), null)
  } finally {
    dir.closeSync()
  }

  const alias = folder + '/soft'
  await call(fs.symlink, 'data', alias)
  assert.equal(await call(fs.readlink, alias), 'data')
  assert.equal((await call(fs.lstat, alias)).isSymbolicLink(), true)
  const linkOwner = fs.lstatSync(alias)
  await call(fs.lchown, alias, linkOwner.uid, linkOwner.gid)
  assert.equal(fs.lstatSync(alias).uid, linkOwner.uid)
  fs.lchownSync(alias, linkOwner.uid, linkOwner.gid)
  assert.equal(fs.lstatSync(alias).gid, linkOwner.gid)
  const real = await call(fs.realpath, file)
  assert.equal(await call(fs.realpath, alias), real)
  assert.equal(await call(fs.realpath.native, alias), real)
  assert.equal(fs.realpathSync.native(alias), real)
  const hard = folder + '/hard'
  await call(fs.link, file, hard)
  assert.equal(fs.statSync(hard).ino, fs.statSync(file).ino)
  await call(fs.unlink, hard)
  assert.equal(fs.existsSync(hard), false)
  await call(fs.copyFile, file, folder + '/temporary')
  await call(fs.rename, folder + '/temporary', folder + '/copy')
  assert.deepEqual((await call(fs.readdir, folder)).sort(), ['copy', 'data', 'soft'])
  assert.equal(fs.readFileSync(folder + '/copy', 'utf8'), 'abc')
  await call(fs.unlink, alias)
  await assert.rejects(call(fs.lchmod, alias, 0o600), { code: 'ENOENT' })
  assert.throws(() => fs.lchmodSync(alias, 0o600), { code: 'ENOENT' })
  const clone = root + '/clone'
  await call(fs.cp, folder, clone, { recursive: true })
  assert.equal(fs.readFileSync(clone + '/data', 'utf8'), 'abc')
  await call(fs.rm, clone, { recursive: true })
  assert.equal(fs.existsSync(clone), false)
  fs.mkdirSync(clone)
  await call(fs.rmdir, clone)
  assert.equal(fs.existsSync(clone), false)

  // 两个 Promise 入口都执行实际操作，不只比较导出对象是否相等。
  for (const api of [io, fs.promises]) {
    const owned = await api.mkdtempDisposable(root + '/extra-')
    try {
      const destination = owned.path + '/new'
      await api.copyFile(file, destination)
      assert.equal((await api.lstat(destination)).size, 3)
      assert.ok((await api.statfs(owned.path)).bsize > 0)
      assert.deepEqual(await Array.fromAsync(api.glob('*', { cwd: owned.path })), ['new'])
      await api.cp(destination, owned.path + '/other')
      assert.equal(fs.readFileSync(owned.path + '/other', 'utf8'), 'abc')
      await api.rm(destination)
      assert.equal(fs.existsSync(destination), false)
      await api.mkdir(destination)
      await api.rmdir(destination)
      assert.equal(fs.existsSync(destination), false)
    } finally {
      await owned.remove()
    }
    assert.equal(fs.existsSync(owned.path), false)
  }
  for (const Type of [fs.FileReadStream, fs.ReadStream]) {
    const input = new Type(file)
    const result = input.compose(async function* (source) {
      for await (const chunk of source) yield chunk.toString().toUpperCase()
    })
    assert.deepEqual(await result.toArray(), ['ABC'])
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
assert.equal(fs.existsSync(root), false)
'ok'
