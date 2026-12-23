const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = fs.promises
const events = require('node:events')
const wait = require('node:timers/promises').setTimeout
// macOS 原生目录监听会异步注册首次订阅，Android 仍测试监听后立即写入。
const registered = () => process.platform === 'darwin' ? wait(50) : undefined
const beforeTimeout = async (task, action) => {
  let timer
  try {
    return await Promise.race([task, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Missing file event: ' + action)), 3000)
    })])
  } finally {
    clearTimeout(timer)
  }
}
await io.mkdir('folder')
const watcher = fs.watch('folder', { encoding: 'buffer' })
watcher.unref()
watcher.ref()
try {
  const event = (async () => {
    for await (const row of events.on(watcher, 'change', { close: ['close'] })) {
      if (row[1]?.toString() === 'item') return row
    }
  })()
  await registered()
  await io.writeFile('folder/item', 'a')
  const [type, name] = await beforeTimeout(event, 'watch')
  assert.ok(['rename', 'change'].includes(type))
  assert.ok(Buffer.isBuffer(name))
  assert.equal(name.toString(), 'item')
} finally {
  const closed = events.once(watcher, 'close')
  watcher.close()
  watcher.close()
  await beforeTimeout(closed, 'close')
}
const updates = []
const first = () => updates.push('first')
const current = new Promise((resolve, reject) => {
  const observed = fs.watchFile('folder/item', { interval: 20, bigint: true }, first)
  observed.on('error', reject)
  const duplicate = fs.watchFile('folder/item', { interval: 20, bigint: true }, (now, previous) => {
    if (now.size === 3n) resolve([now.size, previous.size])
  })
  assert.equal(duplicate, observed)
  fs.unwatchFile('folder/item', first)
})
try {
  await wait(80)
  await io.appendFile('folder/item', 'bc')
  assert.deepStrictEqual(await beforeTimeout(current, 'watchFile'), [3n, 1n])
  assert.deepStrictEqual(updates, [])
} finally {
  fs.unwatchFile('folder/item')
}
await io.mkdir('tree')
await io.mkdir('tree/deep')
const treeController = new AbortController()
const iter = io.watch('tree', { recursive: true, signal: treeController.signal })
try {
  const next = (async () => {
    for await (const item of iter) {
      if (item.filename === 'deep/new') return item
    }
  })()
  await registered()
  await io.writeFile('tree/deep/new', 'value')
  const value = await beforeTimeout(next, 'recursive watch')
  assert.equal(value.filename, 'deep/new')
} finally {
  treeController.abort()
  await iter.return()
}
const controller = new AbortController()
const aborted = io.watch('tree', { signal: controller.signal }).next()
controller.abort()
await assert.rejects(beforeTimeout(aborted, 'abort'), { code: 'ABORT_ERR' })
'ok'
