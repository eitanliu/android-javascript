const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
const file = 'watch-poll.txt'
const count = name => process.getActiveResourcesInfo().filter(type => type === name).length
const before = count('StatWatcher')
const timers = count('Timeout')
const noop = () => {}

// 同一路径共享轮询，两个调用各有一份可恢复的引用。删除未注册的监听器不能扣减引用。
const second = () => {}
const shared = fs.watchFile(file, noop)
try {
  assert.equal(shared.constructor.name, 'StatWatcher')
  assert.equal(Object.hasOwn(fs, 'StatWatcher'), false)
  assert.equal(shared.start(), undefined)
  for (const key of ['start', 'stop', 'ref', 'unref']) {
    assert.equal(Object.getPrototypeOf(shared).propertyIsEnumerable(key), true)
  }
  assert.equal(fs.watchFile('./' + file, second), shared)
  assert.equal(count('StatWatcher'), before + 1)
  fs.unwatchFile(file, () => {})
  assert.equal(shared.unref(), shared)
  assert.equal(count('StatWatcher'), before + 1)
  shared.unref().unref()
  assert.equal(count('StatWatcher'), before)
  assert.equal(shared.ref(), shared)
  shared.ref().ref()
  fs.unwatchFile(file, second)
  assert.equal(count('StatWatcher'), before + 1)
  shared.unref()
  assert.equal(count('StatWatcher'), before)
} finally {
  fs.unwatchFile(file)
}

// 无引用时仍能接收真实变化。从首次缺失通知推进到文件创建，不靠固定时长猜测轮询进度。
const prepared = file + '.ready'
await fs.promises.writeFile(prepared, 'sample')
const watcher = fs.watchFile(file, { persistent: false, interval: 20, bigint: true }, noop)
const timeout = Promise.withResolvers()
const timer = setTimeout(() => timeout.reject(new Error('Missing watchFile notification')), 5000)
try {
  assert.equal(count('StatWatcher'), before)
  const [missing] = await Promise.race([once(watcher, 'change'), timeout.promise])
  assert.equal(missing.nlink, 0n)
  assert.equal(count('Timeout'), timers + 1)
  const update = once(watcher, 'change')
  // 直接写入会短暂暴露已创建但尚未写入的零字节文件。改名让一次通知就能读到完整内容。
  const [[current, previous]] = await Promise.race([
    Promise.all([update, fs.promises.rename(prepared, file)]), timeout.promise,
  ])
  assert.equal(previous.size, 0n)
  assert.equal(current.size, 6n)
  assert.equal(count('StatWatcher'), before)
  watcher.ref()
  assert.equal(count('StatWatcher'), before + 1)
  assert.equal(count('Timeout'), timers + 1)
  const stopped = once(watcher, 'stop')
  fs.unwatchFile(file, noop)
  assert.equal(count('StatWatcher'), before)
  await Promise.race([stopped, timeout.promise])
  watcher.ref()
  assert.equal(count('StatWatcher'), before)
} finally {
  clearTimeout(timer)
  fs.unwatchFile(file)
  await fs.promises.rm(file, { force: true })
  await fs.promises.rm(prepared, { force: true })
}

// 原生先创建句柄再检查间隔，失败后可能暂时出现在资源清单，单独验证错误码。
for (const interval of [-1, 1.25, 2 ** 32]) {
  assert.throws(() => fs.watchFile(file, { interval }, noop), { code: 'ERR_OUT_OF_RANGE' })
}
assert.throws(() => fs.watchFile(file, { interval: '20' }, noop), { code: 'ERR_INVALID_ARG_TYPE' })
'ok'
