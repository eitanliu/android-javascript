const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const { setTimeout: wait } = require('node:timers/promises')
const { report } = process
const { signal, reportOnSignal, directory, filename, excludeEnv, excludeNetwork } = report
const initial = process.listenerCount('SIGUSR2')
const other = process.listenerCount('SIGTERM')
try {
  Object.assign(report, { directory: '.', filename: 'signal.json', excludeEnv: true, excludeNetwork: true })
  assert.equal(signal, 'SIGUSR2')
  assert.equal(reportOnSignal, false)
  assert.throws(() => { report.signal = 'UNKNOWN' }, { code: 'ERR_UNKNOWN_SIGNAL' })
  assert.throws(() => { report.reportOnSignal = 1 }, { code: 'ERR_INVALID_ARG_TYPE' })
  report.reportOnSignal = true
  report.reportOnSignal = true
  assert.equal(process.listenerCount('SIGUSR2'), initial + 1)
  report.signal = 'SIGTERM'
  assert.equal(process.listenerCount('SIGUSR2'), initial)
  assert.equal(process.listenerCount('SIGTERM'), other + 1)
  report.signal = 'SIGUSR2'
  assert.equal(process.listenerCount('SIGTERM'), other)
  const delivered = once(process, 'SIGUSR2')
  assert.equal(process.kill(process.pid, 'SIGUSR2'), true)
  let timer
  try {
    await Promise.race([delivered, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Signal not delivered')), 2000)
    })])
  } finally {
    clearTimeout(timer)
  }
  let data
  for (let attempt = 0; attempt < 100 && !data; attempt++) {
    try {
      data = JSON.parse(await fs.readFile('signal.json', 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      await wait(10)
    }
  }
  assert.equal(data.header.event, 'SIGUSR2')
  assert.equal(data.header.trigger, 'Signal')
  assert.equal(data.header.filename, 'signal.json')
  assert.equal('environmentVariables' in data, false)
  assert.equal('networkInterfaces' in data.header, false)
} finally {
  report.reportOnSignal = false
  Object.assign(report, { signal, reportOnSignal, directory, filename, excludeEnv, excludeNetwork })
}
assert.equal(process.listenerCount('SIGUSR2'), initial)
'ok'
