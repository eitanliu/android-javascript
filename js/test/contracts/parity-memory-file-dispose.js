const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { once } = require('node:events')
const { promisify } = require('node:util')

// 原生 Node 和内存卷都在独立目录中验证释放及未刷新数据的处理。
const exists = promisify(fs.exists)
async function verifyDisposal() {
  const directory = await io.mkdtemp('dispose-')
  try {
    assert.equal(await exists(directory), true)
    assert.equal(await exists(directory + '/absent'), false)
    const first = await io.opendir(directory)
    assert.equal(first[Symbol.dispose](), undefined)
    assert.equal(first[Symbol.dispose](), undefined)
    await first[Symbol.asyncDispose]()
    assert.throws(() => first.readSync(), { code: 'ERR_DIR_CLOSED' })
    await assert.rejects(first.close(), { code: 'ERR_DIR_CLOSED' })
    const second = await io.opendir(directory)
    const closing = second[Symbol.asyncDispose]()
    assert.throws(() => second.readSync(), { code: 'ERR_DIR_CLOSED' })
    await closing
    await second[Symbol.asyncDispose]()
    assert.equal(second[Symbol.dispose](), undefined)

    const pending = await io.opendir(directory)
    const reading = pending.read()
    assert.throws(() => pending[Symbol.dispose](), { code: 'ERR_DIR_CONCURRENT_OPERATION' })
    const release = pending[Symbol.asyncDispose]()
    assert.equal(await reading, null)
    await release
    assert.throws(() => pending.readSync(), { code: 'ERR_DIR_CLOSED' })

    for (const sync of [false, true]) {
      const file = directory + '/stream-' + sync
      const log = new fs.Utf8Stream({ fd: file, sync, minLength: 32 })
      const events = []
      log.on('finish', () => events.push('finish'))
      log.on('close', () => events.push('close'))
      const closed = once(log, 'close')
      if (!sync) await once(log, 'ready')
      log.write('pending')
      assert.equal(log[Symbol.dispose](), undefined)
      assert.equal(log[Symbol.dispose](), undefined)
      await closed
      assert.deepEqual(events, ['close'])
      assert.equal(await io.readFile(file, 'utf8'), '')
    }
  } finally {
    await io.rm(directory, { recursive: true, force: true })
  }
  assert.equal(await exists(directory), false)
}
await verifyDisposal()
'ok'
