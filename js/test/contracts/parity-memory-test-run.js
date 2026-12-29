const assert = require('node:assert/strict')
const { run } = require('node:test')
const { tap } = require('node:test/reporters')
const { Readable } = require('node:stream')
const fs = require('node:fs')
const path = require('node:path')

// 只运行临时目录中显式列出的测试文件。断言、嵌套、跳过和待办均应出现在结构化事件与 TAP 中。
const directory = fs.mkdtempSync('test-run-')
try {
  const filename = path.resolve(directory, 'cases.cjs')
  fs.writeFileSync(filename, [
    "const { test, describe, it } = require('node:test')",
    "test('one', t => { t.assert.equal(t.filePath, __filename); t.diagnostic('hello') })",
    "test.skip('later', () => { throw Error('not reached') })",
    "test('pending', { todo: 'unfinished' }, () => { throw Error('expected') })",
    "describe('suite', () => { it('nested', async t => t.assert.equal(await Promise.resolve(1), 1)) })",
  ].join('\n'))
  fs.writeFileSync(path.resolve(directory, 'ignored.test.cjs'), "throw Error('unexpected discovery')")
  let setup
  let summary
  const events = []
  const stream = run({
    files: [filename],
    isolation: 'none',
    setup(source) {
      setup = source
      source.on('test:pass', data => events.push(['pass', data.name, data.nesting]))
      source.on('test:fail', data => events.push(['fail', data.name, data.todo, data.details.error.code]))
      source.on('test:summary', data => { summary = data })
    },
  })
  assert.ok(stream instanceof Readable)
  assert.equal(stream.constructor.name, 'TestsStream')
  assert.equal(stream.readableObjectMode, true)
  let text = ''
  for await (const chunk of tap(stream)) text += chunk
  assert.equal(setup, stream)
  assert.deepEqual(events, [
    ['pass', 'one', 0],
    ['pass', 'later', 0],
    ['fail', 'pending', 'unfinished', 'ERR_TEST_FAILURE'],
    ['pass', 'nested', 1],
    ['pass', 'suite', 0],
  ])
  assert.equal(summary.success, true)
  assert.deepEqual({ ...summary.counts }, {
    tests: 4, failed: 0, passed: 2, cancelled: 0, skipped: 1, todo: 1, topLevel: 4, suites: 1,
  })
  assert.match(text, /^TAP version 13\n/)
  assert.match(text, /# hello\n/)
  assert.match(text, /ok 2 - later # SKIP/)
  assert.match(text, /not ok 3 - pending # TODO unfinished/)
  assert.match(text, /    ok 1 - nested/)
  assert.match(text, /1\.\.4\n# tests 4/)

  // 用真实套件和两个测试接收者核对原型、方法提取、断言隔离与清理时序。
  const contexts = path.resolve(directory, 'contexts.cjs')
  fs.writeFileSync(contexts, `
    const assert = require('node:assert/strict')
    const { test, suite } = require('node:test')
    function check(value, name) {
      const Type = value.constructor
      const proto = Object.getPrototypeOf(value)
      assert.equal(Type.name, name)
      assert.equal(Type.length, 1)
      assert.equal(Object.getPrototypeOf(proto), Object.prototype)
      assert.deepEqual(Object.keys(value), [])
      assert.ok(new Type() instanceof Type)
      assert.throws(() => Type(), TypeError)
      assert.equal(value.filePath, __filename)
      assert.equal(value.signal.aborted, false)
      assert.equal(value.attempt, 0)
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'name')
      assert.equal(descriptor.enumerable, false)
      assert.equal(descriptor.set, undefined)
      assert.equal(descriptor.get.call(value), value.name)
      assert.throws(() => descriptor.get.call({}), TypeError)
      const { diagnostic } = value
      assert.throws(() => diagnostic('invalid'), TypeError)
      diagnostic.call(value, 'ready')
    }
    suite('receiver', s => {
      check(s, 'SuiteContext')
      assert.equal(s.name, 'receiver')
      assert.equal('test' in s, false)
      let previous
      test('first', async t => {
        check(t, 'TestContext')
        assert.equal(t.fullName, 'receiver > first')
        assert.equal(t.passed, false)
        assert.equal(t.assert, t.assert)
        assert.equal(t.mock, t.mock)
        const { after, waitFor } = t
        assert.throws(() => after(() => {}), TypeError)
        after.call(t, () => assert.equal(t.passed, true))
        assert.throws(() => waitFor(1), { code: 'ERR_INVALID_ARG_TYPE' })
        assert.throws(() => waitFor(() => {}, { interval: -1 }), { code: 'ERR_OUT_OF_RANGE' })
        let calls = 0
        assert.equal(await waitFor(() => {
          if (++calls === 1) throw Error('retry')
          return 42
        }, { interval: 1 }), 42)
        await assert.rejects(waitFor(() => new Promise(() => {}), { timeout: 5 }), /waitFor\\(\\) timed out/)
        previous = t
      })
      test('second', t => {
        assert.equal(previous.passed, true)
        assert.equal(previous.signal.aborted, true)
        assert.equal(previous.after, t.after)
        assert.notEqual(previous.assert, t.assert)
        const descriptor = Object.getOwnPropertyDescriptor(t.constructor.prototype, 'name')
        assert.equal(descriptor.get.call(previous), 'first')
        assert.equal(descriptor.get.call(t), 'second')
        assert.throws(() => descriptor.get.call(s), TypeError)
      })
    })
  `)
  const names = []
  for await (const { type, data } of run({ files: [contexts], isolation: 'none' })) {
    if (type === 'test:fail') throw data.details.error
    if (type === 'test:pass') names.push(data.name)
  }
  assert.deepEqual(names, ['first', 'second', 'receiver'])

  // 原生运行器归还事件流后还需一次事件循环清理上一批上下文。
  await new Promise(resolve => setImmediate(resolve))
  // 断言表在首次读取时决定是否计入计划。先注册的子测试不追溯计数，运行中跳过仍执行清理。
  const plans = path.resolve(directory, 'plans.cjs')
  fs.writeFileSync(plans, `
    const test = require('node:test')
    const assert = require('node:assert/strict')
    const cleaned = []
    test('cached', t => {
      const checks = t.assert
      t.plan(0)
      checks.ok(true)
    })
    test('late', t => {
      const checks = t.assert
      t.plan(1)
      checks.ok(true)
    })
    test('planned', t => {
      t.plan(1)
      t.assert.ok(true)
    })
    test('parent', async t => {
      t.afterEach(child => { cleaned.push(child.name) })
      await t.test('child', child => {
        child.after(() => { cleaned.push('after') })
        child.skip('later')
      })
      t.plan(0)
      assert.deepEqual(cleaned, ['child', 'after'])
    })
  `)
  const eventsByName = []
  for await (const { type, data } of run({ files: [plans], isolation: 'none' })) {
    if (type === 'test:fail') {
      assert.equal(data.details.error.message, 'plan expected 1 assertions but received 0')
      eventsByName.push('fail:' + data.name)
    }
    if (type === 'test:pass') eventsByName.push(data.name)
  }
  assert.deepEqual(eventsByName, ['cached', 'fail:late', 'planned', 'child', 'parent'])
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}
'ok'
