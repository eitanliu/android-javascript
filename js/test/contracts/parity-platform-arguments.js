const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { signals } = require('node:os').constants
const { convertProcessSignalToExitCode, inspect } = require('node:util')

// 不提供引擎名称，参数在接触底层实现前即被拒绝。
assert.throws(() => crypto.setEngine({ constructor: { name: 42 } }, 'invalid'), {
  name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'The "id" argument must be of type string. Received [Object]',
})
for (const value of ['x'.repeat(28), 'y'.repeat(29), "a'b", 'a\nb']) {
  const text = value.length === 29 ? 'y'.repeat(25) + '...' : value
  const expected = text.includes("'") ? JSON.stringify(text) : "'" + text + "'"
  assert.throws(() => crypto.setEngine('', value), {
    code: 'ERR_INVALID_ARG_TYPE', message: 'The "flags" argument must be of type number. Received type string (' + expected + ')',
  })
}

// 校验错误中的可选名称来自当前平台的信号表，不发送任何信号。
const names = Object.keys(signals)
const allowed = names.map(name => "'" + name + "'").join(', ')
assert.equal(convertProcessSignalToExitCode('SIGTERM'), 128 + signals.SIGTERM)
for (const invalid of ['siginfo', 'SIG_UNKNOWN', null, 0, Symbol('missing')]) {
  assert.throws(() => convertProcessSignalToExitCode(invalid), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE',
    message: "The argument 'signalCode' must be one of: " + allowed + '. Received ' + inspect(invalid),
  })
}
if (Object.hasOwn(signals, 'SIGINFO')) {
  assert.equal(convertProcessSignalToExitCode('SIGINFO'), 128 + signals.SIGINFO)
} else {
  assert.throws(() => convertProcessSignalToExitCode('SIGINFO'), { code: 'ERR_INVALID_ARG_VALUE' })
}
'ok'
