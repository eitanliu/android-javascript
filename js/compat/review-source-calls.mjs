// 资料中的二级命名空间和弃用入口单独执行，不加入默认反射清单或 verifiedApis。
function sample(name, apis, run, fixtures = {}, ...options) {
  const id = 'behavior/source-' + name
  const inputs = Object.entries(fixtures)
  return {
    id, category: 'behavior', filename: id + '.cjs', apis,
    modules: [...new Set(apis.map(key => key.split('.')[0]))],
    source: 'return await (' + run.toString() + ')(require, ...' + JSON.stringify(options) + ')',
    ...(inputs.length ? {
      mode: 'memory',
      fixtures: inputs.map(([path, content]) => ({ path, base64: Buffer.from(content).toString('base64') })),
    } : {}),
  }
}

async function unicode(require) {
  const assert = require('node:assert/strict')
  const { ucs2 } = require('node:punycode')
  assert.equal((await import('node:punycode')).ucs2, ucs2)
  for (const [text, codes] of [
    ['', []], ['A\u0000乙', [65, 0, 0x4e59]], ['💡', [0x1f4a1]],
    ['\ud800\ud800\udc00\udfff', [0xd800, 0x10000, 0xdfff]],
  ]) {
    assert.deepEqual(ucs2.decode(text), codes)
    assert.equal(ucs2.encode(codes), text)
  }
  assert.equal(ucs2.encode(Uint32Array.of(65, 0x1f4a1)), 'A💡')
  assert.throws(() => ucs2.encode([0x110000]), RangeError)
  return 'Unicode pairs and unpaired surrogates'
}

async function legacyExtend(require) {
  const assert = require('node:assert/strict')
  const { _extend } = require('node:util')
  assert.equal((await import('node:util'))._extend, _extend)
  const calls = []
  const warnings = []
  const observe = warning => {
    if (warning.code === 'DEP0060') warnings.push(warning.name)
  }
  process.on('warning', observe)
  try {
    const source = Object.create({ inherited: 1 }, {
      first: { enumerable: true, get() { calls.push('first'); return 1 } },
      second: { enumerable: true, get() { calls.push('second'); return 2 } },
      hidden: { value: 3 },
    })
    source[Symbol('hidden')] = 4
    const target = { first: 0 }
    assert.equal(_extend(target, source), target)
    assert.deepEqual(target, { first: 1, second: 2 })
    assert.deepEqual(calls, ['second', 'first'])
    for (const value of [null, false, 'string', () => {}]) assert.equal(_extend(target, value), target)
    assert.deepEqual(target, { first: 1, second: 2 })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(warnings, ['DeprecationWarning'])
    return 'Own enumerable string keys, reverse order, one DEP0060'
  } finally {
    process.off('warning', observe)
  }
}

function register(require) {
  const api = require('node:test')
  const assert = require('node:assert/strict')
  assert.equal(Object.getPrototypeOf(api.assert), null)
  assert.throws(() => api.assert.register(7, 8), { code: 'ERR_INVALID_ARG_TYPE', message: /"name"/ })
  assert.throws(() => api.assert.register('sample', false), { code: 'ERR_INVALID_ARG_TYPE', message: /"fn"/ })
  api('first', t => {
    assert.equal(api.assert.register('answer', function (value) {
      assert.equal(this, t)
      return value * 2
    }), undefined)
    const methods = t.assert
    assert.equal(methods.answer(21), 42)
    api.assert.register('answer', value => value + 1)
    assert.equal(t.assert, methods)
    assert.equal(methods.answer(21), 42)
  })
  api('second', t => assert.equal(t.assert.answer(21), 22))
}

function snapshots(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test')
  const { snapshot } = api
  const trace = []
  assert.equal(snapshot.setResolveSnapshotPath(file => {
    assert.equal(require('node:path').basename(file), 'probe.cjs')
    trace.push('path')
    return 'expected.snapshot'
  }), undefined)
  const serializers = [
    value => { trace.push(value.id); return value.id + 1 },
    value => { trace.push('text'); return 'value=' + value },
  ]
  assert.equal(snapshot.setDefaultSnapshotSerializers(serializers), undefined)
  serializers.length = 0
  assert.throws(() => snapshot.setResolveSnapshotPath(null), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => snapshot.setDefaultSnapshotSerializers([true]), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(trace, [])
  api('format', t => {
    t.assert.snapshot({ id: 41 })
    t.assert.snapshot({ id: 6 })
    assert.deepEqual(trace, ['path', 41, 'text', 6, 'text'])
  })
}

async function runTests(require) {
  const assert = require('node:assert/strict')
  const api = require('node:test')
  const passed = []
  let summary
  for await (const { type, data } of api.run({ files: ['probe.cjs'], isolation: 'none' })) {
    if (type === 'test:fail') throw data.details.error
    if (type === 'test:pass') passed.push(data.name)
    if (type === 'test:summary') summary = data
  }
  assert.equal(summary.success, true)
  assert.ok(passed.length > 0)
  return passed.join(', ')
}

function contextFixture(require, only) {
  const { test, describe, it } = require('node:test')
  const assert = require('node:assert/strict')
  const pass = () => {}
  for (const tags of [[''], ['Or'], ['two words'], ['bad*']]) {
    assert.throws(() => test('bad', { tags }, pass), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  assert.throws(() => test('bad', { tags: [false] }, pass), { code: 'ERR_INVALID_ARG_TYPE' })
  test('outer', { only: only || undefined, tags: ['Top', 'TOP', 'group'] }, async t => {
    assert.equal(t.workerId, 1)
    assert.deepEqual(t.tags, ['top', 'group'])
    assert.ok(Object.isFrozen(t.tags))
    await t.test('base', pass)
    assert.equal(t.runOnly('yes'), undefined)
    await t.test('plain', pass)
    await t.test('inner', { only: true, tags: ['inner', 'Group'] }, async child => {
      assert.deepEqual(child.tags, ['top', 'group', 'inner'])
      await child.test('implicit', pass)
      await child.test('special', { only: true }, pass)
      await child.test('later', pass)
      child.runOnly(false)
      await child.test('last', pass)
    })
    await t.test('still filtered', pass)
    t.runOnly(0)
    await t.test('resumed', pass)
    await t.test('excluded', { only: false }, pass)
    await t.test('skipped', { skip: true }, () => assert.fail('explicit skip'))
  })
  if (only) {
    describe.only('suite', { tags: ['SUITE'] }, s => {
      assert.equal(s.runOnly, undefined)
      assert.equal(s.assert, undefined)
      it('plain suite', () => assert.fail('unselected'))
      it.only('picked', pass)
    })
  }
}

async function runContext(require, isolation, only) {
  const assert = require('node:assert/strict')
  const { run } = require('node:test')
  const names = []
  const numbers = []
  let warnings = 0
  let summary
  for await (const { type, data } of run({ files: ['probe.cjs'], isolation, only })) {
    if (type === 'test:fail') throw data.details.error
    if (type === 'test:pass') {
      names.push(data.name)
      if (data.nesting === 1) numbers.push(data.testNumber)
      if (data.name === 'inner') assert.deepEqual(data.tags, ['top', 'group', 'inner'])
      if (data.name === 'skipped') assert.equal(data.skip, true)
    }
    if (type === 'test:diagnostic' && data.message.includes('runOnly')) warnings++
    if (type === 'test:summary') summary = data
  }
  const filter = isolation === 'none' || only
  const expected = filter
    ? ['base', 'implicit', 'special', 'last', 'inner', 'resumed', 'skipped', 'outer']
    : ['base', 'plain', 'implicit', 'special', 'later', 'last', 'inner', 'still filtered', 'resumed', 'excluded', 'skipped', 'outer']
  const positions = filter ? [1, 2, 3, 4] : [1, 2, 3, 4, 5, 6, 7]
  if (only) {
    expected.push('picked', 'suite')
    positions.push(1)
  }
  assert.deepEqual(names, expected)
  assert.deepEqual(numbers, positions)
  assert.equal(summary.success, true)
  assert.equal(summary.counts.skipped, 1)
  assert.equal(warnings, filter ? 0 : 4)
  return { isolation, only, passed: summary.counts.passed, skipped: summary.counts.skipped, warnings }
}

function contextCases() {
  return [['none', false], ['none', true], ['process', false], ['process', true]].map(([isolation, only]) =>
    sample('test-run-only-' + isolation + '-' + only, [
      'node:test.TestContext.prototype.runOnly', 'node:test.TestContext.prototype.tags', 'node:test.TestContext.prototype.workerId',
    ], runContext, {
      'probe.cjs': '(' + contextFixture.toString() + ')(require, ' + only + ')',
    }, isolation, only))
}

export function sourceCallCases() {
  return [
    sample('punycode-ucs2-roundtrip', ['node:punycode.ucs2.decode', 'node:punycode.ucs2.encode'], unicode),
    sample('util-extend-order', ['node:util._extend'], legacyExtend),
    sample('test-assert-register-context', ['node:test.assert.register'], runTests, {
      'probe.cjs': '(' + register.toString() + ')(require)',
    }),
    sample('test-snapshot-path-serialization', [
      'node:test.snapshot.setResolveSnapshotPath', 'node:test.snapshot.setDefaultSnapshotSerializers',
    ], runTests, {
      'probe.cjs': '(' + snapshots.toString() + ')(require)',
      'expected.snapshot': 'exports["format 1"] = "\\nvalue=42\\n";\nexports["format 2"] = "\\nvalue=7\\n";\n',
    }),
    ...contextCases(),
  ]
}
