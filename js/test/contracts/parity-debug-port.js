const assert = require('node:assert/strict')
const previous = process.debugPort
try {
  process.debugPort = 0
  assert.equal(process.debugPort, 0)
  process.debugPort = '9421'
  assert.equal(process.debugPort, 9421)
  process.debugPort = 1024.9
  assert.equal(process.debugPort, 1024)
  for (const value of [1, 1023, -1, 65536]) {
    assert.throws(() => { process.debugPort = value }, { code: 'ERR_OUT_OF_RANGE' })
    assert.equal(process.debugPort, 1024)
  }
} finally {
  process.debugPort = previous
}
'ok'
