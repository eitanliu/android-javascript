const assert = require('node:assert/strict')
const { report } = process
const fatal = report.reportOnFatalError
assert.equal(typeof fatal, 'boolean')
try {
  report.reportOnFatalError = true
  assert.equal(report.reportOnFatalError, true)
  assert.throws(() => { report.reportOnFatalError = 'true' }, { code: 'ERR_INVALID_ARG_TYPE' })
  report.reportOnFatalError = false
  assert.equal(report.reportOnFatalError, false)
} finally {
  report.reportOnFatalError = fatal
}
assert.equal(typeof process.allowedNodeEnvironmentFlags.has, 'function')
assert.equal(process.allowedNodeEnvironmentFlags.has('--no-such-session-option'), false)
assert.ok(process.allowedNodeEnvironmentFlags instanceof Set)
assert.equal(Object.isFrozen(process.config), true)
assert.equal(Object.isFrozen(process.config.variables), true)
assert.equal(typeof process.config.variables.target_arch, 'string')
assert.equal(process.domain, null)
const original = process.exitCode
try {
  process.exitCode = '15'
  assert.equal(process.exitCode, 15)
  process.exitCode = null
  assert.equal(process.exitCode, undefined)
  assert.throws(() => { process.exitCode = 1.5 }, { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => { process.exitCode = 'bad' }, { code: 'ERR_INVALID_ARG_TYPE' })
} finally {
  process.exitCode = original
}
const { excludeEnv, excludeNetwork, reportOnUncaughtException } = report
try {
  report.excludeEnv = true
  report.excludeNetwork = true
  const sample = report.getReport(Object.assign(new Error('check'), { code: 'SAMPLE' }))
  assert.equal(sample.header.event, 'JavaScript API')
  assert.equal(sample.header.trigger, 'GetReport')
  assert.equal(sample.header.cwd, process.cwd())
  assert.equal(sample.header.platform, process.platform)
  assert.equal(sample.javascriptStack.message, 'Error: check')
  assert.equal(sample.javascriptStack.errorProperties.code, 'SAMPLE')
  assert.ok(Array.isArray(sample.javascriptStack.stack))
  assert.equal('environmentVariables' in sample, false)
  assert.equal('networkInterfaces' in sample.header, false)
  assert.throws(() => report.getReport(42), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => process.setUncaughtExceptionCaptureCallback(1), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(process.hasUncaughtExceptionCaptureCallback(), false)
  report.reportOnUncaughtException = true
  process.setUncaughtExceptionCaptureCallback(() => {})
  assert.equal(process.hasUncaughtExceptionCaptureCallback(), true)
  assert.equal(report.reportOnUncaughtException, false)
  assert.throws(() => process.setUncaughtExceptionCaptureCallback(() => {}), { code: 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET' })
  process.setUncaughtExceptionCaptureCallback(null)
  assert.equal(process.hasUncaughtExceptionCaptureCallback(), false)
  assert.equal(report.reportOnUncaughtException, true)
  const raised = new Error('capture sample')
  const delivered = await new Promise(resolve => {
    process.setUncaughtExceptionCaptureCallback(resolve)
    process.nextTick(() => { throw raised })
  })
  assert.equal(delivered, raised)
  process.setUncaughtExceptionCaptureCallback(null)
  assert.equal(process.hasUncaughtExceptionCaptureCallback(), false)
} finally {
  if (process.hasUncaughtExceptionCaptureCallback()) process.setUncaughtExceptionCaptureCallback(null)
  Object.assign(report, { excludeEnv, excludeNetwork, reportOnUncaughtException })
}
'ok'
