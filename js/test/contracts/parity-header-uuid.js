const assert = require('node:assert/strict')
const { validateHeaderValue } = require('node:http')
const { randomUUIDv7 } = require('node:crypto')

// 合法字段值通过验证时不返回替代字符串，宽松模式额外接受非换行控制字符。
for (const value of ['', 0, 'first\tsecond', 'caf\xe9', ['first', 'second']]) {
  assert.equal(validateHeaderValue('x-example', value), undefined)
}
assert.throws(() => validateHeaderValue('x-example', '\x01'), { code: 'ERR_INVALID_CHAR' })
assert.equal(validateHeaderValue('x-example', '\x01', true), undefined)
assert.throws(() => validateHeaderValue('x-example', '\r\n', true), { code: 'ERR_INVALID_CHAR' })

// 只验证公开文本格式、版本和变体位，以及 UUIDv7 的毫秒时间戳。
const format = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
for (const args of [[], [{ disableEntropyCache: false }], [{ disableEntropyCache: true }]]) {
  const before = Date.now()
  const id = randomUUIDv7(...args)
  const after = Date.now()
  assert.equal(typeof id, 'string')
  assert.match(id, format)
  const time = Number.parseInt(id.slice(0, 13).replace('-', ''), 16)
  assert.ok(time >= Math.min(before, after) && time <= Math.max(before, after))
}
'ok'
