const assert = require('node:assert/strict')
const { OutgoingMessage, validateHeaderName, validateHeaderValue } = require('node:http')
const { isReadable } = require('node:stream')
const { errorMonitor } = require('node:events')

function failure(run, code, message) {
  let error
  try {
    run()
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof TypeError)
  assert.equal(error.constructor, TypeError)
  assert.equal(error.code, code)
  assert.equal(error.message, message)
  assert.equal(Object.hasOwn(error, 'toString'), false)
  assert.deepEqual(Object.keys(error), ['code'])
  const text = 'TypeError [' + code + ']: ' + message
  assert.equal(String(error), text)
  assert.ok(error.stack === text || error.stack.startsWith(text + '\n    at '))
  error.code = 'changed'
  assert.equal(String(error), text)
  return error
}

for (const [name, value] of [
  [validateHeaderName, validateHeaderValue],
  [validateHeaderName.withoutStackTrace, validateHeaderValue.withoutStackTrace],
]) {
  const log = []
  const label = { [Symbol.toPrimitive](hint) { log.push('label:' + hint); return 'Field' } }
  const field = { [Symbol.toPrimitive](hint) { log.push('name:' + hint); return 'x-key' } }
  const header = {
    get valueOf() { throw Error('unexpected numeric conversion') },
    get toString() {
      log.push('read')
      return () => { log.push('convert'); return 'valid' }
    },
  }
  assert.equal(name('x-key', label), undefined)
  assert.equal(value(field, header), undefined)
  assert.deepEqual(log.splice(0), ['read', 'convert'])
  const invalidName = failure(() => name(field, label), 'ERR_INVALID_HTTP_TOKEN',
    'Field must be a valid HTTP token ["x-key"]')
  assert.deepEqual(log.splice(0), ['label:string', 'name:string'])
  const other = failure(() => name(Symbol('x')), 'ERR_INVALID_HTTP_TOKEN',
    'Header name must be a valid HTTP token ["Symbol(x)"]')
  assert.equal(Object.getPrototypeOf(invalidName), Object.getPrototypeOf(other))
  failure(() => name('bad\nkey'), 'ERR_INVALID_HTTP_TOKEN', 'Header name must be a valid HTTP token ["bad\nkey"]')
  failure(() => value(['x', 'y']), 'ERR_HTTP_INVALID_HEADER_VALUE', 'Invalid value "undefined" for header "[ \'x\', \'y\' ]"')
  const bad = { [Symbol.toPrimitive](hint) { log.push('value:' + hint); return '\x01' } }
  const invalidValue = failure(() => value(field, bad), 'ERR_INVALID_CHAR', 'Invalid character in header content ["x-key"]')
  assert.deepEqual(log.splice(0), ['value:string', 'name:string'])
  assert.equal(value(field, bad, true), undefined)
  assert.deepEqual(log.splice(0), ['value:string'])
  assert.notEqual(Object.getPrototypeOf(invalidName), Object.getPrototypeOf(invalidValue))
  if (value === validateHeaderValue.withoutStackTrace) assert.equal(invalidValue.stack, String(invalidValue))
  assert.throws(() => value('x', Symbol('value')), TypeError)
  const sentinel = Error('conversion')
  assert.throws(() => value('x', { toString() { throw sentinel } }), error => error === sentinel)
}

// 只有写入端的消息不会读取目标属性。错误同步分发，重复调用不改变消息流状态。
const outgoing = new OutgoingMessage()
const destination = { get write() { throw Error('unexpected destination access') } }
const errors = []
outgoing.on(errorMonitor, error => errors.push(error))
assert.throws(() => outgoing.pipe(destination), error => error === errors[0])
outgoing.once('error', error => errors.push(error))
assert.equal(outgoing.pipe(destination), undefined)
assert.equal(errors.length, 3)
assert.equal(errors[1], errors[2])
assert.notEqual(errors[0], errors[1])
assert.equal(Object.getPrototypeOf(errors[0]), Object.getPrototypeOf(errors[1]))
errors[0].code = 'changed'
assert.equal(String(errors[0]), 'Error [ERR_STREAM_CANNOT_PIPE]: Cannot pipe, not readable')
assert.equal(isReadable(outgoing), null)
assert.equal(outgoing.writable, true)
assert.equal(outgoing.destroyed, false)
assert.equal(outgoing.errored, null)
'ok'
