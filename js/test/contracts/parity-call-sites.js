const assert = require('node:assert/strict')
const { getCallSites } = require('node:util')
const Module = require('node:module')
assert.equal(require('node:sys').getCallSites, getCallSites)
assert.equal(require('node:sys').getCallSites(1).length, 1)
assert.equal(getCallSites.length, 0)

// 先校验选项，再校验帧数。对象形式和双参数形式遵循同一组选项规则。
for (const args of [[null], [[]], [1, null], [0, { sourceMap: 'yes' }], ['10'], [{}, {}]]) {
  assert.throws(() => getCallSites(...args), { code: 'ERR_INVALID_ARG_TYPE' })
}
for (const count of [0, -1, 0.5, NaN, Infinity, 201]) {
  assert.throws(() => getCallSites(count), { code: 'ERR_OUT_OF_RANGE' })
}
assert.ok(getCallSites({ sourceMap: false }).length <= 10)

// 获取原始调用位置不能运行应用安装的格式化器，也不能改变已有栈配置。
const hook = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')
let called = false
function observe() {
  return getCallSites(2)
}
function outer() {
  return observe()
}
try {
  const formatter = () => {
    called = true
    throw new Error('unexpected stack formatter')
  }
  Error.prepareStackTrace = formatter
  Error.stackTraceLimit = 0
  const sites = outer()
  assert.equal(Error.prepareStackTrace, formatter)
  assert.equal(Error.stackTraceLimit, 0)
  assert.equal(called, false)
  assert.deepEqual(sites.map(frame => frame.functionName), ['observe', 'outer'])
  for (const site of sites) {
    assert.equal(Object.getPrototypeOf(site), null)
    assert.equal(typeof site.scriptName, 'string')
    assert.ok(site.lineNumber > 0 && site.columnNumber > 0)
    assert.equal(site.column, site.columnNumber)
    if (Object.hasOwn(site, 'scriptId')) assert.equal(typeof site.scriptId, 'string')
  }
} finally {
  if (hook) Object.defineProperty(Error, 'prepareStackTrace', hook)
  else delete Error.prepareStackTrace
  if (limit) Object.defineProperty(Error, 'stackTraceLimit', limit)
  else delete Error.stackTraceLimit
}

// 不依赖宿主文件。源映射仅在明确要求时恢复原始路径、位置和符号名。
const previous = Module.getSourceMapsSupport()
try {
  Module.setSourceMapsSupport(true)
  const payload = { version: 3, sources: ['origin.js'], names: ['original'], mappings: ';;AAUCA' }
  const source = [
    'const { getCallSites } = require("node:util")',
    'module.exports = function generated(sourceMap) {',
    '  return getCallSites(1, { sourceMap })[0]',
    '}',
    '//# sourceMappingURL=data:application/json;base64,' + Buffer.from(JSON.stringify(payload)).toString('base64'),
  ].join('\n')
  const mod = new Module('call-sites')
  mod.filename = require('node:path').resolve('probe.generated.js')
  mod._compile(source, mod.filename)
  const generated = mod.exports(false)
  assert.equal(generated.scriptName, mod.filename)
  assert.equal(generated.functionName, 'generated')
  assert.equal(generated.lineNumber, 3)
  assert.equal(generated.columnNumber, 10)
  const mapped = mod.exports(true)
  assert.match(mapped.scriptName, /^file:.*\/origin\.js$/)
  assert.equal(mapped.functionName, 'original')
  assert.equal(mapped.lineNumber, 11)
  assert.equal(mapped.columnNumber, 2)
  assert.equal(mapped.column, mapped.columnNumber)
  assert.equal(Object.hasOwn(mapped, 'scriptId'), false)
} finally {
  Module.setSourceMapsSupport(previous.enabled, previous)
}
'ok'
