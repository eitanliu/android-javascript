const check = require('node:assert/strict')
const signals = require('node:os').constants.signals
const util = require('node:util')
const timer = setTimeout(() => process.exit(1), 1000)
util.setTraceSigInt(false)
check.equal(process.kill(process.pid, 0), true)
check.throws(() => process.kill(process.pid, 'INVALID'), { code: 'ERR_UNKNOWN_SIGNAL' })
check.throws(() => process.kill('invalid', 0), { code: 'ERR_INVALID_ARG_TYPE' })
let count = 0
process.once('SIGTERM', (name, number) => {
  check.equal(name, 'SIGTERM')
  check.equal(number, signals.SIGTERM)
  check.equal(count, 1)
  clearTimeout(timer)
  process.exit(33)
})
check.equal(process.kill(process.pid, signals.SIGTERM), true)
count++
new Promise(() => {})
