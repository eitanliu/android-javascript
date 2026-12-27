const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { getEventListeners, once } = require('node:events')
const reason = new Error('cancel watch')
const aborted = AbortSignal.abort(reason)
const absent = 'absent-watch-directory'
assert.equal(io.watch, fs.promises.watch)
assert.equal(io.watch.name, 'watch')
assert.equal(fs.watch.name, 'watch')

// 参数校验在首次迭代时发生。无效选项先于取消，预先取消又先于访问不存在的目录。
for (const [options, code, field] of [
  [null, 'ERR_INVALID_ARG_TYPE', 'options'],
  ['utf8', 'ERR_INVALID_ARG_TYPE', 'options'],
  [{ persistent: 1, recursive: 1 }, 'ERR_INVALID_ARG_TYPE', 'options.persistent'],
  [{ recursive: 1, maxQueue: '2' }, 'ERR_INVALID_ARG_TYPE', 'options.recursive'],
  [{ maxQueue: 0.5, overflow: 'other' }, 'ERR_OUT_OF_RANGE', 'options.maxQueue'],
  [{ maxQueue: Number.MAX_SAFE_INTEGER + 1 }, 'ERR_OUT_OF_RANGE', 'options.maxQueue'],
  [{ maxQueue: '2' }, 'ERR_INVALID_ARG_TYPE', 'options.maxQueue'],
  [{ overflow: 'throw', signal: aborted }, 'ERR_INVALID_ARG_VALUE', 'options.overflow'],
  [{ overflow: false, signal: null }, 'ERR_INVALID_ARG_VALUE', 'options.overflow'],
  [{ signal: {}, ignore: true }, 'ERR_INVALID_ARG_TYPE', 'options.signal'],
  [{ ignore: ['', /skip/], encoding: 'bad' }, 'ERR_INVALID_ARG_VALUE', 'options.ignore[0]'],
  [{ ignore: ['*.tmp', 1] }, 'ERR_INVALID_ARG_TYPE', 'options.ignore[1]'],
  [{ encoding: 'buffer', signal: aborted }, 'ERR_INVALID_ARG_VALUE', 'encoding'],
]) {
  const iterator = io.watch(absent, options)
  assert.equal(iterator[Symbol.asyncIterator](), iterator)
  await assert.rejects(iterator.next(), error => error.code === code && error.message.includes(field))
  assert.deepEqual(await iterator.next(), { value: undefined, done: true })
}
for (const maxQueue of [-1, 0, 1, Number.MAX_SAFE_INTEGER]) {
  const iterator = fs.promises.watch(absent, { maxQueue, signal: aborted })
  await assert.rejects(iterator.next(), error => error.code === 'ABORT_ERR' && error.cause === reason)
}
await assert.rejects(io.watch(absent).next(), { code: 'ENOENT', syscall: 'watch', filename: absent })

const folder = 'watch-options'
await io.mkdir(folder)
try {
  const count = () => process.getActiveResourcesInfo().filter(item => item === 'FSEventWrap').length
  const controller = new AbortController()
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true })
  const iterator = fs.promises.watch(folder, { signal: controller.signal, persistent: false })
  const before = count()
  const reading = iterator.next()
  assert.equal(count(), before)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 2)
  controller.abort(reason)
  await assert.rejects(reading, error => error.name === 'AbortError' && error.code === 'ABORT_ERR' && error.cause === reason)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal((await iterator.next()).done, true)

  // 回调入口仍接受 buffer 编码。ref/unref 改变进程保活，重复关闭只发一次事件。
  const watcher = fs.watch(folder, { encoding: 'buffer', persistent: false })
  assert.equal(watcher.constructor.name, 'FSWatcher')
  assert.equal(Object.hasOwn(fs, 'FSWatcher'), false)
  assert.equal(watcher.start(), undefined)
  for (const key of ['start', 'close', 'ref', 'unref']) {
    assert.equal(Object.getPrototypeOf(watcher).propertyIsEnumerable(key), true)
  }
  let closes = 0
  watcher.on('close', () => closes++)
  try {
    const unreferenced = count()
    assert.equal(watcher.ref(), watcher)
    assert.equal(count(), unreferenced + 1)
    assert.equal(watcher.unref(), watcher)
    assert.equal(count(), unreferenced)
  } finally {
    const ended = once(watcher, 'close')
    watcher.close()
    watcher.close()
    await ended
    assert.equal(closes, 1)
  }
} finally {
  await io.rm(folder, { recursive: true, force: true })
}
'ok'
