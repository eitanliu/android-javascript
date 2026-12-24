const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { randomBytes, randomFillSync } = crypto
const count = 1024 * 1024 + 1
const first = randomBytes(count)
assert.ok(Buffer.isBuffer(first))
assert.equal(first.length, count)
const second = await new Promise((resolve, reject) => {
  randomBytes(count, (error, result) => error ? reject(error) : resolve(result))
})
assert.equal(second.length, count)
assert.ok(!first.equals(second))
const output = new Uint16Array(40000)
assert.equal(randomFillSync(output, 2, 39997), output)
assert.equal(output[0], 0)
assert.equal(output[1], 0)
assert.equal(output.at(-1), 0)
assert.ok(output.some(item => item !== 0))
assert.equal(randomBytes(2.9).length, 2)
assert.throws(() => randomBytes('10'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => randomBytes(-1), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => randomFillSync(output, 40001), { code: 'ERR_OUT_OF_RANGE' })
for (let i = 0; i < 3; i++) {
  const target = new Uint8Array(65536)
  assert.equal(crypto.webcrypto.getRandomValues(target), target)
  assert.ok(target.some(item => item !== 0))
}
assert.throws(() => crypto.getRandomValues(new Uint8Array(65537)), { name: 'QuotaExceededError', code: 22 })
assert.throws(() => crypto.getRandomValues(new Float32Array(2)), { name: 'TypeMismatchError', code: 17 })
'ok'
