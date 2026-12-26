const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { getEventListeners } = require('node:events')
const wait = require('node:timers/promises').setTimeout
const folder = 'watch-queue'
const child = folder + '/nested'
await io.mkdir(child, { recursive: true })

async function bounded(task, name) {
  const timeout = Promise.withResolvers()
  const timer = setTimeout(() => timeout.reject(new Error('Watch event did not arrive: ' + name)), 5000)
  try {
    return await Promise.race([task, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

async function exercise(overflow, maxQueue) {
  const controller = new AbortController()
  const { signal } = controller
  const prefix = overflow + String(maxQueue)
  const seen = new Set()
  const unexpected = []
  const delivered = new Map()
  const warned = Promise.withResolvers()
  const warning = item => {
    if (item.message === 'fs.watch maxQueue exceeded') warned.resolve(item.name)
  }
  process.on('warning', warning)
  // 同一文件可能产生多个平台事件。每个名称只放行一次，按实际送达顺序推进，不能用固定休眠推断队列已满。
  function filter(filename) {
    if (filename.endsWith('.tmp') || filename.endsWith('.skip')) unexpected.push(filename)
    const event = delivered.get(filename)
    if (!event || seen.has(filename)) return true
    seen.add(filename)
    event.resolve()
    return false
  }
  const iterator = (overflow === 'ignore' ? io : fs.promises).watch(folder, {
    recursive: true, signal, maxQueue, overflow, ignore: ['*.tmp', /\.skip$/, filter],
  })
  async function publish(suffix) {
    const filename = prefix + '-' + suffix
    const event = Promise.withResolvers()
    delivered.set('nested/' + filename, event)
    await io.writeFile(child + '/' + filename, suffix)
    await event.promise
  }
  async function prepare() {
    // 原生 macOS 文件通知在后台注册。Android 的首次写入由文件端口等待注册完成。
    if (process.platform === 'darwin') await wait(60)
    await io.writeFile(child + '/' + prefix + '.tmp', 'ignored')
    await io.writeFile(child + '/' + prefix + '.skip', 'ignored')
    await publish('ready')
  }
  try {
    const first = iterator.next()
    const observed = maxQueue === 0 ? assert.rejects(first, {
      code: 'ERR_FS_WATCH_QUEUE_OVERFLOW', message: 'fs.watch() queued more than 0 events',
    }) : first
    // 注册读取后立即同时观察写入和读取，避免超时清理时遗留未处理的拒绝。
    const [event] = await bounded(Promise.all([observed, prepare()]), prefix)
    assert.deepEqual(unexpected, [])
    if (maxQueue === 0) {
      assert.equal((await iterator.next()).done, true)
      return
    }
    assert.equal(event.done, false)
    assert.equal(event.value.filename, 'nested/' + prefix + '-ready')
    assert.ok(['rename', 'change'].includes(event.value.eventType))
    assert.equal(Object.getPrototypeOf(event.value), null)
    await bounded(publish('older'), prefix + '-older')
    await bounded(publish('newer'), prefix + '-newer')
    if (overflow === 'error') {
      await assert.rejects(iterator.next(), {
        code: 'ERR_FS_WATCH_QUEUE_OVERFLOW', message: 'fs.watch() queued more than 1 events',
      })
      assert.equal((await iterator.next()).done, true)
    } else {
      assert.equal(await bounded(warned.promise, prefix), 'Warning')
      controller.abort('stopped')
      assert.equal((await iterator.next()).value.filename, 'nested/' + prefix + '-older')
      await assert.rejects(iterator.next(), error => error.code === 'ABORT_ERR' && error.cause === 'stopped')
    }
  } finally {
    process.off('warning', warning)
    controller.abort()
    await iterator.return()
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  }
}

try {
  await exercise('error', 0)
  await exercise('error', 1)
  await exercise('ignore', 1)
  // 直接监听文件时应按指定编码交付文件名。主动 return 也要移除取消监听。
  const file = child + '/event'
  await io.writeFile(file, 'before')
  const controller = new AbortController()
  const iterator = io.watch(file, { encoding: 'hex', signal: controller.signal })
  async function changeFile() {
    if (process.platform === 'darwin') await wait(60)
    await io.appendFile(file, 'after')
  }
  try {
    const [event] = await bounded(Promise.all([iterator.next(), changeFile()]), file)
    assert.equal(event.value.filename, Buffer.from('event').toString('hex'))
    assert.deepEqual(await iterator.return('done'), { value: 'done', done: true })
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  } finally {
    controller.abort()
    await iterator.return()
  }
} finally {
  await io.rm(folder, { recursive: true, force: true })
}
'ok'
