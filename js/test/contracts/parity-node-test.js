const strict = require('node:assert/strict')
const tests = require('node:test')
const modules = require('node:module')
strict.equal(modules.isBuiltin('node:test'), true)
strict.equal(modules.isBuiltin('test'), false)
strict.equal(tests, tests.test)
strict.equal(tests.it, tests.test)
strict.equal(tests.suite, tests.describe)
strict.equal((await import('node:test')).test, tests)

// 检查套件注册和执行边界，普通断言、异步断言及清理钩子均由当前引擎执行。
const log = []
const suite = tests.describe('group', () => {
  log.push('declared')
  tests.before(() => log.push('before'))
  tests.after(() => log.push('after'))
  tests.beforeEach(t => log.push('start:' + t.name))
  tests.afterEach(t => log.push('end:' + t.name))
  tests.it('first', async t => {
    t.plan(3)
    t.assert.strictEqual(tests.getTestContext(), t)
    t.assert.ok(t.fullName.endsWith('group > first'))
    await t.assert.rejects(Promise.reject(new RangeError('failed')), RangeError)
    await new Promise(resolve => setTimeout(resolve, 2))
    log.push('first')
  })
  tests.it.skip('disabled', () => strict.fail('Should not execute'))
  tests.it('second', (t, done) => {
    t.assert.equal(t.signal.aborted, false)
    process.nextTick(() => {
      log.push('second')
      done()
    })
  })
})
strict.ok(log.includes('declared'))
strict.equal(await suite, undefined)
strict.deepEqual(log, [
  'declared', 'before', 'start:first', 'first', 'end:first',
  'start:second', 'second', 'end:second', 'after',
])

// 顶层等待以子测试结算为界。测试结束后信号已中止，测试上下文保留成功状态。
let completed
await tests('outer', async t => {
  completed = t
  await t.test('sub', async child => {
    child.assert.ok(child.fullName.endsWith('outer > sub'))
    await Promise.resolve()
    log.push('sub')
  })
  strict.equal(log.at(-1), 'sub')
})
strict.equal(completed.passed, true)
strict.equal(completed.signal.aborted, true)
'ok'
