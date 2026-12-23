const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')
const { inspect, formatWithOptions } = require('node:util')
assert.equal(typeof fs.realpath.native, 'function')
assert.equal(typeof fs.realpathSync.native, 'function')
assert.equal(typeof process.memoryUsage.rss, 'function')
for (const method of ['hostname', 'homedir']) {
  assert.equal(os[method].withoutStackTrace(), os[method]())
}
assert.ok(os.uptime.withoutStackTrace() >= 0)
for (const [fn, args, failure] of [
  [http.validateHeaderName, ['bad name'], 'ERR_INVALID_HTTP_TOKEN'],
  [http.validateHeaderValue, ['test', undefined], 'ERR_HTTP_INVALID_HEADER_VALUE'],
  [http.validateHeaderValue, ['test', 'bad\nline'], 'ERR_INVALID_CHAR'],
]) {
  const validate = fn.withoutStackTrace
  assert.throws(() => validate(...args), error => {
    assert.equal(error.code, failure)
    assert.equal(error.stack.includes('\n'), false)
    assert.equal(error.stack, 'TypeError [' + failure + ']: ' + error.message)
    return true
  })
}
assert.equal(http.validateHeaderName.withoutStackTrace('x'), undefined)
assert.equal(http.validateHeaderValue.withoutStackTrace('x', 'text'), undefined)
assert.equal(inspect.custom, Symbol.for('nodejs.util.inspect.custom'))
assert.ok(Object.isSealed(inspect.defaultOptions))
const saved = { ...inspect.defaultOptions }
const sample = {
  [inspect.custom](depth, options, render) {
    assert.equal(typeof render, 'function')
    return 'view/' + depth + '/' + options.colors
  },
}
try {
  inspect.defaultOptions = { depth: 1, sorted: true }
  assert.equal(inspect(sample), 'view/1/false')
  assert.equal(inspect({ z: 1, a: sample }), '{ a: view/0/false, z: 1 }')
  assert.equal(formatWithOptions({ depth: 3 }, '%O', sample), 'view/3/false')
  assert.equal(inspect([1, 2, 3], { maxArrayLength: 1 }), '[ 1, ... 2 more items ]')
  assert.equal(inspect(1234567, { numericSeparator: true }), '1_234_567')
  assert.throws(() => { inspect.defaultOptions = 30 }, { code: 'ERR_INVALID_ARG_TYPE' })
} finally {
  inspect.defaultOptions = saved
}
'ok'
