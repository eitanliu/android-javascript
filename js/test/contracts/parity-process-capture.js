const assert = require('node:assert/strict')
const set = process.setUncaughtExceptionCaptureCallback
const has = process.hasUncaughtExceptionCaptureCallback
const report = process.report
const initial = report.reportOnUncaughtException
let calls = 0
const fn = () => { calls++ }
const duplicate = {
  code: 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET',
  message: '`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active',
}
assert.equal(has(), false)
try {
  // 重置时恢复的是最近一次成功注册前的报告开关。首次重置使用默认值。
  report.reportOnUncaughtException = true
  assert.equal(set(null), undefined)
  assert.equal(report.reportOnUncaughtException, false)
  assert.throws(() => set(), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "fn" argument must be of type function or null. Received undefined',
  })
  report.reportOnUncaughtException = true
  assert.equal(set(fn), undefined)
  assert.equal(has(), true)
  assert.equal(report.reportOnUncaughtException, false)
  assert.throws(() => set(fn), duplicate)
  assert.throws(() => set(0), {
    name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "fn" argument must be of type function or null. Received type number (0)',
  })
  for (const id of ['domain', 'node:domain']) {
    assert.throws(() => require(id), {
      code: 'ERR_DOMAIN_CALLBACK_NOT_AVAILABLE',
      message: 'A callback was registered through process.setUncaughtExceptionCaptureCallback(), which is mutually exclusive with using the `domain` module',
    })
    assert.equal(process.setUncaughtExceptionCaptureCallback, set)
    assert.equal(has(), true)
  }
  set(null)
  assert.equal(has(), false)
  assert.equal(report.reportOnUncaughtException, true)
  report.reportOnUncaughtException = false
  set(null)
  assert.equal(report.reportOnUncaughtException, true)

  // 失败的加载不缓存。domain 接手后拒绝优先于参数类型检查，查询函数本身保持不变。
  const domain = require('node:domain')
  assert.equal(require('domain'), domain)
  assert.equal(process.hasUncaughtExceptionCaptureCallback, has)
  assert.notEqual(process.setUncaughtExceptionCaptureCallback, set)
  assert.equal(process.setUncaughtExceptionCaptureCallback.length, 1)
  for (const argument of [null, fn, 1]) {
    assert.throws(() => process.setUncaughtExceptionCaptureCallback(argument), {
      code: 'ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE',
      message: 'The `domain` module is in use, which is mutually exclusive with calling process.setUncaughtExceptionCaptureCallback()',
    })
  }
  const owner = domain.create()
  owner.enter()
  try {
    assert.equal(has(), false)
    owner.on('error', fn)
    assert.equal(has(), false)
    owner.on('change', fn)
    assert.equal(has(), true)
    assert.equal(report.reportOnUncaughtException, false)
    assert.throws(() => set(fn), duplicate)
  } finally {
    owner.exit()
  }
  assert.equal(has(), false)
  assert.equal(report.reportOnUncaughtException, true)
  owner.enter()
  try {
    assert.equal(has(), true)
    owner.off('error', fn)
    assert.equal(has(), false)
  } finally {
    owner.exit()
  }
  assert.equal(calls, 0)
} finally {
  set(null)
  report.reportOnUncaughtException = initial
}
'ok'
