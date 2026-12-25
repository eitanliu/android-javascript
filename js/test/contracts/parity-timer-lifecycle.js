const assert = require('node:assert/strict')
const seen = []
const record = warning => seen.push(warning.name)
process.on('warning', record)
try {
  for (const delay of [undefined, 0, -2, -1, NaN, NaN, 2 ** 31, Infinity]) {
    const timer = setTimeout(() => assert.fail('cleared timer'), delay)
    assert.equal(timer._idleTimeout, 1)
    assert.equal(timer._destroyed, false)
    clearTimeout(timer)
    assert.equal(timer._destroyed, true)
    assert.equal(timer._idleTimeout, -1)
    assert.equal(timer._onTimeout, undefined)
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['TimeoutNegativeWarning', 'TimeoutNaNWarning', 'TimeoutOverflowWarning', 'TimeoutOverflowWarning'])
} finally {
  process.off('warning', record)
}

// 到期后 refresh 应重新启用原回调，显式取消后则不得重新保活。
let calls = 0
const timer = setTimeout(() => calls++, 1.5)
assert.equal(timer._idleTimeout, 1.5)
await new Promise(resolve => setTimeout(resolve, 15))
assert.equal(calls, 1)
assert.equal(timer._destroyed, true)
assert.equal(timer.refresh(), timer)
assert.equal(timer._destroyed, false)
clearTimeout(timer)
timer.refresh()
assert.equal(timer._destroyed, true)
assert.throws(() => setTimeout(() => {}, 1n), TypeError)
'ok'
