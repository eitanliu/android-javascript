const assert = require('node:assert/strict')
const fs = require('node:fs')
const files = require('node:fs/promises')
const timers = require('node:timers')
const scheduled = require('node:timers/promises')

// 文档中的实例类型由工厂返回，不是同名模块导出。两种导入路径交付相同的句柄。
assert.equal(fs.promises, files)
assert.equal(timers.promises, scheduled)
assert.equal(Object.hasOwn(files, 'FileHandle'), false)
assert.equal(Object.hasOwn(timers, 'Timeout'), false)
assert.equal(Object.hasOwn(timers, 'Immediate'), false)
const root = 'returned-handles'
const file = root + '/example'
await files.mkdir(root)
try {
  for (const api of [fs.promises, files]) {
    const handle = await api.open(file, 'w+')
    try {
      assert.equal(handle.constructor.name, 'FileHandle')
      const field = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(handle), 'fd')
      assert.equal(Object.hasOwn(handle, 'fd'), false)
      assert.equal(field.enumerable, false)
      assert.equal(field.configurable, true)
      assert.equal(field.set, undefined)
      assert.equal(Reflect.set(handle, 'fd', handle.fd), false)
      assert.equal(handle.truncate.length, 0)
      await handle.writeFile('abc')
      await handle.truncate(2)
      assert.equal((await handle.stat()).size, 2)
      await handle.truncate()
      assert.equal((await handle.stat()).size, 0)
      const calls = []
      handle.on('close', function () { calls.push([this === handle, handle.fd]) })
      const { close } = handle
      assert.equal(close.name, 'close')
      const pending = close()
      assert.deepEqual(calls, [[true, -1]])
      await pending
      await close()
      assert.equal(calls.length, 1)
      for (const [name, syscall] of [
        ['stat', 'fstat'], ['datasync', 'fdatasync'], ['sync', 'fsync'], ['truncate', 'ftruncate'],
        ['read', 'read'], ['readv', 'readv'], ['write', 'write'], ['writev', 'writev'],
        ['writeFile', 'writeFile'], ['appendFile', 'writeFile'], ['readFile', 'readFile'],
        ['chmod', 'fchmod'], ['chown', 'fchown'], ['utimes', 'futimes'],
      ]) {
        await assert.rejects(handle[name](), { code: 'EBADF', syscall, message: 'file closed' })
      }
      assert.throws(() => handle.readableWebStream(), { code: 'ERR_INVALID_STATE', message: 'Invalid state: The FileHandle is closed' })
      assert.throws(() => handle.readLines(), { code: 'ERR_OUT_OF_RANGE' })
      assert.throws(() => handle.createReadStream(), { code: 'ERR_OUT_OF_RANGE' })
      assert.throws(() => handle.createWriteStream(), { code: 'ERR_OUT_OF_RANGE' })
    } finally {
      await handle[Symbol.asyncDispose]()
    }
  }
  // 等待中的写入继续持有同一描述符。关闭通知只发一次，所有数据写完后才释放宿主资源。
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  async function* pieces() {
    yield 'before'
    started.resolve()
    await pending.promise
    yield 'after'
  }
  const destination = await files.open(file, 'w+')
  const fd = destination.fd
  const closed = []
  destination.on('close', () => closed.push(destination.fd))
  const written = destination.writeFile(pieces())
  try {
    await started.promise
    const closing = destination.close()
    assert.deepEqual(closed, [fd])
    assert.equal(destination.fd, fd)
    assert.equal(destination.close(), closing)
    assert.throws(() => destination.readableWebStream(), {
      code: 'ERR_INVALID_STATE', message: 'Invalid state: The FileHandle is closing',
    })
    assert.equal((await destination.stat()).size, 6)
    pending.resolve()
    await written
    assert.equal(destination.fd, -1)
    await closing
    assert.deepEqual(closed, [fd])
    assert.equal(await files.readFile(file, 'utf8'), 'beforeafter')
  } finally {
    pending.resolve()
    await Promise.allSettled([written, destination.close()])
  }
  await files.writeFile(file, '甲\r\n\n乙\u2028丙\u2029丁')
  for (const method of ['createReadStream', 'createWriteStream']) {
    const active = await files.open(file, 'r+')
    const port = active[method]({ autoClose: false })
    const closing = active.close()
    assert.ok(active.fd >= 0)
    assert.equal(active.close(), closing)
    await closing
    assert.equal(active.fd, -1)
    assert.equal(port.destroyed, true)
  }
  const source = await files.open(file)
  try {
    const lines = source.readLines({ highWaterMark: 1 })
    assert.equal(lines.crlfDelay, Infinity)
    assert.equal(lines.getPrompt(), '> ')
    assert.equal(lines.question, undefined)
    const values = []
    for await (const line of lines) values.push(line)
    assert.deepEqual(values, ['甲', '', '乙', '丙', '丁'])
  } finally {
    await source.close()
  }
  const dir = await files.opendir(root)
  assert.ok(dir instanceof fs.Dir)
  assert.equal((await dir.read()).name, 'example')
  assert.equal(await dir.read(), null)
  await dir[Symbol.asyncDispose]()
  await assert.rejects(dir.read(), { code: 'ERR_DIR_CLOSED' })
} finally {
  await files.rm(root, { recursive: true, force: true })
}

// 计时器引用、刷新和销毁通过工厂返回值核对，不把内部构造器当作导出名称。
const timeout = timers.setTimeout(() => assert.fail('cancelled timeout'), 1000)
const immediate = timers.setImmediate(() => assert.fail('cancelled immediate'))
assert.equal(timeout.constructor.name, 'Timeout')
assert.equal(immediate.constructor.name, 'Immediate')
const id = Number(timeout)
assert.equal(timeout.refresh(), timeout)
assert.equal(Number(timeout), id)
for (const handle of [timeout, immediate]) {
  assert.equal(handle.unref().hasRef(), false)
  assert.equal(handle.ref().hasRef(), true)
  assert.equal(handle[Symbol.dispose](), undefined)
}
assert.equal(timeout.close(), timeout)
assert.equal(await scheduled.scheduler.yield(), undefined)
assert.equal(await scheduled.scheduler.wait(1), undefined)
'ok'
