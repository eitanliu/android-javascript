const assert = require('node:assert/strict')
const util = require('node:util')
const sys = require('node:sys')

// 首次写入时才解析日志函数，随后复用回调交付的同一个函数。
for (const logger of [util.debuglog, util.debug, sys.debuglog, sys.debug]) {
  const calls = []
  const log = logger('JS_RUNTIME_ALIAS_TEST', write => calls.push(write))
  assert.equal(calls.length, 0)
  assert.equal(log('value: %d', 42), undefined)
  assert.equal(log('again'), undefined)
  assert.equal(calls.length, 1)
  assert.equal(typeof calls[0], 'function')
  assert.equal(typeof log.enabled, 'boolean')
  assert.equal(calls[0].enabled, log.enabled)
  assert.equal(calls[0]('direct'), undefined)
}
assert.equal(sys.styleText(['bold', 'red'], 'tag', { validateStream: false }), '\x1b[1m\x1b[31mtag\x1b[39m\x1b[22m')
assert.throws(() => sys.styleText('invalid-style', 'tag', { validateStream: false }), { code: 'ERR_INVALID_ARG_VALUE' })

// 使用真实实例读取标签并经过标准字符串转换，不以描述符存在代替行为。
for (const api of [util, sys]) {
  const encoder = new api.TextEncoder()
  const decoder = new api.TextDecoder()
  assert.equal(encoder[Symbol.toStringTag], 'TextEncoder')
  assert.equal(decoder[Symbol.toStringTag], 'TextDecoder')
  assert.equal(Object.prototype.toString.call(encoder), '[object TextEncoder]')
  assert.equal(Object.prototype.toString.call(decoder), '[object TextDecoder]')
  assert.equal(decoder.decode(encoder.encode('中文🙂')), '中文🙂')
}

const mime = new sys.MIMEType('TEXT/Plain; charset=UTF-8; name="two words"')
assert.equal(mime.type, 'text')
assert.equal(mime.subtype, 'plain')
assert.equal(mime.essence, 'text/plain')
mime.type = 'APPlication'
mime.subtype = 'JSON'
assert.equal(mime.type, 'application')
assert.equal(mime.subtype, 'json')
assert.equal(mime.essence, 'application/json')
assert.equal(mime.toString(), 'application/json;charset=UTF-8;name="two words"')
assert.throws(() => { mime.type = 'bad value' }, { code: 'ERR_INVALID_MIME_SYNTAX' })
assert.throws(() => { mime.subtype = 'bad value' }, { code: 'ERR_INVALID_MIME_SYNTAX' })
assert.equal(mime.essence, 'application/json')
'ok'
