const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = 'observe.dat'
fs.writeFileSync(path, 'first')
function observe(callback) {
  return async () => {
    const before = await fs.promises.readFile(path, 'utf8')
    callback?.(before)
    return fs.promises.readFile(path, 'utf8')
  }
}
const reader = observe(before => {
  if (before === 'first') fs.appendFileSync(path, '-more')
})
assert.equal(await reader(), 'first-more')
assert.equal(await observe()(), 'first-more')
const failure = observe(() => {
  fs.appendFileSync('missing/fail', 'x')
})
await assert.rejects(failure(), { code: 'ENOENT' })

// 原本异步且未等待的回调不应被自动等待。
const release = Promise.withResolvers()
function notify(callback) {
  return async () => {
    callback()
    return 'ready'
  }
}
const pending = notify(async () => { await release.promise })
assert.equal(await pending(), 'ready')
release.resolve()
'ok'
