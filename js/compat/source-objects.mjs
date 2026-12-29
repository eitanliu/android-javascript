// 分别从两个公开入口构造并加载模块。构造参数保留为 id 和 path，搜索路径来自实际加载的文件。
function loadedModule(require, named) {
  const assert = require('node:assert/strict')
  const path = require('node:path')
  const api = require('node:module')
  const id = 'declared/entry.cjs'
  const owner = named ? new api.Module(id) : new api(id)
  const file = path.resolve('project/lib/entry.cjs')
  const child = path.resolve('project/lib/child.cjs')
  assert.equal(owner.id, id)
  assert.equal(owner.path, 'declared')
  assert.equal(owner.filename, null)
  assert.equal(owner.loaded, false)
  assert.deepEqual(owner.exports, {})
  assert.deepEqual(owner.children, [])
  assert.equal(Object.hasOwn(owner, 'paths'), false)
  assert.equal(owner.load(file), undefined)
  for (const key of ['id', 'path', 'filename', 'loaded', 'exports', 'children', 'paths']) {
    assert.ok(Object.hasOwn(owner, key), key)
  }
  assert.equal(owner.id, id)
  assert.equal(owner.path, 'declared')
  assert.equal(owner.filename, file)
  assert.equal(owner.loaded, true)
  assert.deepEqual(owner.exports, { duringLoad: false, value: 42 })
  assert.equal(owner.children.length, 1)
  const [dependency] = owner.children
  assert.equal(dependency.filename, child)
  assert.equal(dependency.loaded, true)
  assert.equal(dependency.exports.answer, 42)
  assert.equal(owner.require('./child.cjs'), dependency.exports)
  assert.equal(owner.children.length, 1)
  assert.deepEqual(owner.paths.slice(0, 3), [
    path.resolve('project/lib/node_modules'), path.resolve('project/node_modules'), path.resolve('node_modules'),
  ])
  return 'ok'
}

// 显式错误消息和自动消息分别验证。宽松入口和严格入口的 equal 操作符不同。
function assertionDetails(require, module) {
  const check = require('node:assert/strict')
  const api = require(module)
  const actual = { label: 'actual' }
  const expected = { label: 'expected' }
  function inspect(error, operator, generatedMessage) {
    check.ok(error instanceof api.AssertionError)
    for (const key of ['actual', 'expected', 'operator', 'code', 'generatedMessage']) {
      const descriptor = Object.getOwnPropertyDescriptor(error, key)
      check.ok(descriptor?.enumerable && descriptor.writable && descriptor.configurable, key)
    }
    check.equal(error.code, 'ERR_ASSERTION')
    check.equal(error.actual, actual)
    check.equal(error.expected, expected)
    check.equal(error.operator, operator)
    check.equal(error.generatedMessage, generatedMessage)
  }
  const explicit = new api.AssertionError({ actual, expected, operator: 'deepStrictEqual', message: 'sample' })
  inspect(explicit, 'deepStrictEqual', false)
  check.equal(explicit.message, "sample\n+ actual - expected\n\n  {\n+   label: 'actual'\n-   label: 'expected'\n  }\n")
  const automatic = new api.AssertionError({ actual, expected, operator: 'deepStrictEqual' })
  inspect(automatic, 'deepStrictEqual', true)
  check.equal(automatic.message, explicit.message.replace('sample', 'Expected values to be strictly deep-equal:'))
  const negative = new api.AssertionError({ actual: 1, expected: 2, operator: 'notDeepEqual' })
  check.equal(negative.message, 'Expected values not to be loosely deep-equal:\n\n1\n\nshould not loosely deep-equal\n\n2')
  for (const operator of ['strictEqual', 'deepStrictEqual', 'partialDeepStrictEqual']) {
    const issue = new api.AssertionError({ actual: 1, expected: 2, message: 'why', operator })
    check.equal(issue.message, 'why\n\n1 !== 2\n')
    check.equal(issue.generatedMessage, false)
  }
  const grouped = new api.AssertionError({ message: 'group', details: [explicit] })
  check.equal(grouped.actual, undefined)
  check.equal(grouped.expected, undefined)
  check.equal(grouped.operator, undefined)
  check.equal(grouped['actual 0'], actual)
  check.equal(grouped['expected 0'], expected)
  check.equal(grouped['operator 0'], 'deepStrictEqual')
  check.equal(grouped['message 0'], explicit.message)
  check.equal(grouped['stack trace 0'], explicit.stack)
  check.throws(() => new api.AssertionError([]), { code: 'ERR_INVALID_ARG_TYPE' })
  check.throws(() => api.equal(actual, expected), error => {
    inspect(error, module === 'node:assert' ? '==' : 'strictEqual', true)
    return true
  })
  return 'ok'
}

function sample(id, module, receiver, fields, run, argument) {
  const sourceVerificationTypes = Object.fromEntries(fields.map(key => [receiver + '.prototype.' + key, 'value']))
  return {
    id, category: 'behavior', filename: id + '.cjs', modules: [module],
    apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
    source: 'return (' + run.toString() + ')(require, ' + JSON.stringify(argument) + ')',
  }
}

export function sourceObjectCases() {
  const scripts = [
    ['project/lib/entry.cjs', "module.exports = { duringLoad: module.loaded, value: require('./child.cjs').answer }"],
    ['project/lib/child.cjs', 'exports.answer = 42'],
  ]
  const modules = [false, true].map(named => ({
    ...sample('behavior/source-object-module-' + (named ? 'named' : 'default'), 'node:module',
      named ? 'node:module.Module' : 'node:module', ['id', 'path', 'filename', 'loaded', 'exports', 'children', 'paths'],
      loadedModule, named),
    mode: 'memory',
    fixtures: scripts.map(([path, source]) => ({ path, base64: Buffer.from(source).toString('base64') })),
  }))
  const assertions = ['node:assert', 'node:assert/strict'].map(module =>
    sample('behavior/source-object-assert-' + (module.endsWith('/strict') ? 'strict' : 'default'), module,
      module + '.AssertionError', ['actual', 'expected', 'operator', 'code', 'generatedMessage'], assertionDetails, module))
  return [...modules, ...assertions]
}
