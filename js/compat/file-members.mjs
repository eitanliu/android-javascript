// 两端都只访问本用例创建的文件。仅内存卷的返回对象探针核验 uid、gid，不请求宿主身份权限。
export async function inspectFileMembers(require, capture) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = require('node:fs/promises')
  const { once } = require('node:events')
  const folder = 'file-members'
  const file = folder + '/item'
  const payload = Buffer.from('abc中文')
  await io.mkdir(folder)
  try {
    const output = fs.createWriteStream(file)
    const wrote = capture?.('node:fs.WriteStream', output)
    assert.equal(output.path, file)
    assert.equal(output.bytesWritten, 0)
    const closed = once(output, 'close')
    output.end(payload)
    await closed
    assert.equal(output.bytesWritten, payload.length)
    wrote?.('path', 'bytesWritten')

    const input = fs.createReadStream(file, { start: 1, end: 4 })
    const read = capture?.('node:fs.ReadStream', input)
    assert.equal(input.path, file)
    assert.equal(input.bytesRead, 0)
    const chunks = []
    for await (const chunk of input) chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks), payload.subarray(1, 5))
    assert.equal(input.bytesRead, 4)
    read?.('path', 'bytesRead')

    function checkDirent(entry, parent) {
      assert.ok(entry instanceof fs.Dirent)
      assert.deepEqual(Object.keys(entry), ['name', 'parentPath'])
      assert.equal(entry.parentPath, parent)
      assert.ok(Buffer.isBuffer(entry.name))
      assert.equal(entry.name.toString(), 'item')
      assert.equal(entry.isFile(), true)
      assert.equal(entry.isDirectory(), false)
    }
    const raw = Buffer.from(folder)
    const options = { encoding: 'buffer', withFileTypes: true }
    const [entry] = await io.readdir(raw, options)
    const checked = capture?.('node:fs.Dirent', entry)
    checkDirent(entry, raw)
    checked?.('name', 'parentPath')
    const [callbackEntry] = await new Promise((resolve, reject) => {
      fs.readdir(raw, options, (error, items) => error ? reject(error) : resolve(items))
    })
    checkDirent(callbackEntry, raw)
    const dir = await io.opendir(folder, { encoding: 'buffer' })
    try {
      checkDirent(await dir.read(), folder)
    } finally {
      await dir.close()
    }
    await io.mkdir(folder + '/child')
    await assert.rejects(io.readdir(raw, { ...options, recursive: true }), { code: 'ERR_INVALID_ARG_TYPE' })
    await assert.rejects(io.readdir(folder, { ...options, recursive: true }), { code: 'ERR_INVALID_ARG_TYPE' })
    const numbers = await io.stat(file)
    const big = await io.stat(file, { bigint: true })
    const numericFields = ['dev', 'mode', 'nlink', 'rdev', 'blksize', 'ino', 'size', 'blocks']
    if (capture) numericFields.splice(3, 0, 'uid', 'gid')
    const dates = ['atime', 'mtime', 'ctime', 'birthtime']
    const milliseconds = dates.map(time => time + 'Ms')
    const nanoseconds = dates.map(time => time + 'Ns')
    const numeric = capture?.('node:fs.Stats', numbers)
    const integers = capture?.('node:fs.BigIntStats', big)
    assert.equal(numbers.constructor.name, 'Stats')
    assert.equal(big.constructor.name, 'BigIntStats')
    assert.ok(numbers instanceof fs.Stats)
    assert.equal(big instanceof fs.Stats, false)
    if (capture) {
      assert.deepEqual(Object.keys(numbers), [...numericFields, ...milliseconds])
      assert.deepEqual(Object.keys(big), [...numericFields, ...milliseconds, ...nanoseconds])
    }
    for (const key of numericFields) {
      assert.ok(Number.isInteger(numbers[key]), key)
      assert.equal(typeof big[key], 'bigint', key)
      assert.equal(Number(big[key]), numbers[key], key)
    }
    assert.equal(numbers.size, payload.length)
    assert.equal(numbers.mode & fs.constants.S_IFMT, fs.constants.S_IFREG)
    assert.ok(numbers.blksize > 0 && numbers.nlink > 0 && numbers.blocks >= 0)
    for (const key of dates) {
      const ms = key + 'Ms'
      const ns = key + 'Ns'
      assert.equal(Object.hasOwn(numbers, ns), false)
      assert.ok(Number.isFinite(numbers[ms]))
      assert.equal(typeof big[ns], 'bigint')
      assert.equal(big[ms], big[ns] / 1000000n)
      for (const stats of [numbers, big]) {
        assert.equal(Object.hasOwn(stats, key), false)
        const date = stats[key]
        assert.equal(date.getTime(), Math.round(Number(stats[ms])))
        assert.equal(Object.hasOwn(stats, key), true)
        assert.equal(date, stats[key])
      }
    }
    numeric?.(...numericFields, ...milliseconds)
    integers?.(...numericFields, ...milliseconds, ...nanoseconds)

    const volume = await io.statfs(file)
    const large = await io.statfs(file, { bigint: true })
    for (const key of ['type', 'bsize', 'frsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree']) {
      assert.ok(Number.isInteger(volume[key]), key)
      assert.equal(typeof large[key], 'bigint', key)
    }
    assert.equal(Number(large.bsize), volume.bsize)
    assert.ok(volume.bsize > 0 && volume.bavail <= volume.bfree && volume.bfree <= volume.blocks)
  } finally {
    await io.rm(folder, { recursive: true, force: true })
  }
  return 'ok'
}
