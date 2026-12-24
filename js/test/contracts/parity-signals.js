const assert = require('node:assert/strict')
const { once } = require('node:events')
const constants = require('node:constants')
const { signals } = require('node:os').constants
const { convertProcessSignalToExitCode } = require('node:util')
assert.equal(Object.isFrozen(signals), true)
for (const name of ['SIGUSR1', 'SIGUSR2', 'SIGIO', 'SIGABRT', 'SIGTERM']) {
  assert.equal(typeof signals[name], 'number', name)
  assert.equal(signals[name], constants[name])
}
for (const [name, number] of Object.entries(signals)) {
  assert.equal(constants[name], number, name)
  assert.equal(convertProcessSignalToExitCode(name), 128 + number, name)
}
if (Object.hasOwn(signals, 'SIGINFO')) {
  assert.notEqual(signals.SIGINFO, signals.SIGIO)
} else {
  assert.equal(Object.hasOwn(constants, 'SIGINFO'), false)
  assert.throws(() => process.kill(process.pid, 'SIGINFO'), { code: 'ERR_UNKNOWN_SIGNAL' })
  assert.throws(() => convertProcessSignalToExitCode('SIGINFO'), { code: 'ERR_INVALID_ARG_VALUE' })
}
assert.throws(() => process.kill(2147483647, 'UNKNOWN'), { code: 'ERR_UNKNOWN_SIGNAL' })
assert.throws(() => process.kill('bad', 'UNKNOWN'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => process.kill(process.pid, 'sigterm'), { code: 'ERR_UNKNOWN_SIGNAL' })
// 原生测试仅在独立进程对已注册处理器的自身发信号。两个别名的处理器都应被通知。
for (const [name, alias] of [['SIGABRT', 'SIGIOT'], ['SIGIO', 'SIGPOLL']]) {
  if (!Object.hasOwn(signals, alias)) continue
  const number = signals[name]
  assert.equal(signals[alias], number)
  for (const value of [name, alias, number]) {
    const timer = setTimeout(() => { throw Error('Missing signal event ' + value) }, 3000)
    try {
      const first = once(process, name)
      const second = once(process, alias)
      assert.equal(process.kill(process.pid, value), true)
      assert.deepStrictEqual(await first, [name, number])
      assert.deepStrictEqual(await second, [alias, number])
    } finally {
      clearTimeout(timer)
    }
  }
}
'ok'
