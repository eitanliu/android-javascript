const assert = require('node:assert/strict')
const fs = require('node:fs')
const io = require('node:fs/promises')
const { promisify } = require('node:util')

// 无目录授权时也能验证回调约定、异常输入和释放协议。
const exists = promisify(fs.exists)
assert.equal(exists, fs.exists[promisify.custom])
assert.equal(await exists(null), false)
assert.equal(await exists('invalid\0name'), false)
assert.throws(() => fs.exists('.'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(promisify(io.opendir), io.opendir)
assert.equal(Object.prototype.toString.call(io.readFile), '[object AsyncFunction]')
assert.equal(typeof fs.Dir.prototype[Symbol.dispose], 'function')
assert.equal(typeof fs.Dir.prototype[Symbol.asyncDispose], 'function')
let destroyed = 0
assert.equal(fs.Utf8Stream.prototype[Symbol.dispose].call({
  destroy() {
    destroyed++
  },
}), undefined)
assert.equal(destroyed, 1)
'ok'
