const assert = require('node:assert/strict')

// 经两个公开构造器分别捕获真实栈帧。设置临时栈钩子时不调用断言，结束后还原。
for (const api of [require('node:assert'), require('node:assert/strict')]) {
  const Type = api.AssertionError
  const failure = new Type({ message: 'checked' })
  assert.equal(Type.isError(failure), true)
  assert.equal(Type.isError(Object.create(Type.prototype)), false)
  assert.equal(Type.isError(new TypeError('invalid')), true)
  assert.equal(Type.prototype.name, 'Error')
  assert.equal(Type.prototype.message, '')
  assert.equal(delete failure.message, true)
  assert.equal(delete failure.name, true)
  assert.equal(failure.name, Type.prototype.name)
  assert.equal(failure.message, Type.prototype.message)
  assert.equal(Error.prototype.toString.call(failure), 'Error')

  function capture() {
    const target = {}
    Type.captureStackTrace(target, capture)
    return target
  }
  function caller() {
    return capture()
  }
  const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')
  const hook = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
  let sites
  let observed
  try {
    Error.stackTraceLimit = 2
    observed = Type.stackTraceLimit
    Error.prepareStackTrace = (error, frames) => frames
    sites = caller().stack
  } finally {
    Object.defineProperty(Error, 'prepareStackTrace', hook)
    Object.defineProperty(Error, 'stackTraceLimit', limit)
  }
  assert.equal(observed, 2)
  assert.equal(sites.length, 2)
  assert.equal(sites[0].getFunctionName(), 'caller')
  const formatted = Type.prepareStackTrace(new Error('captured'), sites)
  assert.equal(formatted, 'Error: captured\n    at ' + sites[0] + '\n    at ' + sites[1])
}
'ok'
