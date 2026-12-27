const assert = require('node:assert/strict')
const util = require('node:util')
const sys = require('node:sys')

// 两个模块的默认导出共享同一对象。旧工具名称不能使基于属性存在性的探测进入不兼容分支。
const utilModule = await import('node:util')
const sysModule = await import('node:sys')
assert.equal(sys, util)
assert.equal(utilModule.default, util)
assert.equal(sysModule.default, sys)
const types = require('node:util/types')
const typesModule = await import('node:util/types')
assert.equal(typesModule.default, types)
assert.equal(util.types, types)
assert.equal(sysModule.types, types)
const legacy = [
  'isBoolean', 'isNull', 'isNullOrUndefined', 'isNumber', 'isString', 'isSymbol', 'isUndefined',
  'isRegExp', 'isObject', 'isDate', 'isError', 'isFunction', 'isPrimitive', 'isBuffer', 'log',
]
for (const api of [util, sys, utilModule, sysModule]) {
  for (const key of legacy) assert.equal(key in api, false, key)
  assert.equal(api.isArray([]), true)
  assert.equal(api.types.isRegExp(/ok/), true)
}
for (const key of [...legacy, 'isArray']) {
  if (key === 'isRegExp' || key === 'isDate') continue
  assert.equal(Object.keys(types).includes(key), false)
  assert.equal(key in typesModule, false)
}
assert.equal(typesModule.isDate(new Date(0)), true)

// Tracing 是工厂结果的类型名。直接导出的只有工厂和活动类别查询。
const trace = require('node:trace_events')
const tracing = await import('node:trace_events')
assert.equal(tracing.default, trace)
assert.deepEqual(Object.keys(trace).sort(), ['createTracing', 'getEnabledCategories'])
assert.deepEqual(Object.keys(tracing).sort(), ['createTracing', 'default', 'getEnabledCategories'])
assert.equal('Tracing' in trace, false)
const categories = ['local']
const tracker = tracing.createTracing({ categories })
assert.equal(tracker.constructor.name, 'Tracing')
assert.equal(tracker.enabled, false)
assert.equal(tracker.categories, 'local')
assert.equal(Reflect.set(tracker, 'categories', 'other'), false)
categories.push('sample')
assert.equal(tracker.categories, 'local,sample')
assert.equal(util.inspect(tracker), "Tracing { enabled: false, categories: 'local,sample' }")
assert.equal(tracker.disable(), undefined)
assert.equal(tracing.getEnabledCategories(), trace.getEnabledCategories())

// 从实际写入流取得控制器，分别检查原型与实例上的中止原因入口。
const web = require('node:stream/web')
const streams = await import('node:stream/web')
assert.equal(streams.default, web)
assert.equal(streams.WritableStreamDefaultController, web.WritableStreamDefaultController)
assert.equal('abortReason' in web.WritableStreamDefaultController.prototype, false)
let control
const destination = new streams.WritableStream({ start(value) { control = value } })
assert.ok(control instanceof web.WritableStreamDefaultController)
assert.equal('abortReason' in control, false)
assert.equal(control.signal.aborted, false)
const reason = Error('stopped')
await destination.abort(reason)
assert.equal(control.signal.aborted, true)
assert.equal(control.signal.reason, reason)
assert.equal('abortReason' in control, false)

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
