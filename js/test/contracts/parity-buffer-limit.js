const assert = require('node:assert/strict')
const api = require('node:buffer')
const limit = api.constants.MAX_LENGTH
assert.equal(limit, ['arm', 'ia32'].includes(process.arch) ? 0x7fffffff : Number.MAX_SAFE_INTEGER)
assert.equal(api.kMaxLength, limit)
assert.throws(() => Buffer.concat([Buffer.of(1)], limit + 1), { code: 'ERR_OUT_OF_RANGE' })
for (const allocate of [Buffer.alloc, Buffer.allocUnsafe, Buffer.allocUnsafeSlow]) {
  assert.throws(() => allocate(limit + 1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => allocate(-1), { code: 'ERR_OUT_OF_RANGE' })
  assert.equal(allocate(3.5).length, 3)
}
// 导出值可改写，但用户代码不能通过覆盖该属性改变内部分配规则。
try {
  api.kMaxLength = 1
  assert.equal(Buffer.alloc(8, 'ab').toString(), 'abababab')
  assert.equal(Buffer.concat([Buffer.of(1), Buffer.of(2)]).length, 2)
} finally {
  api.kMaxLength = limit
}
'ok'
