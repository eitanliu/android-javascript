const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

function statuses(text) {
  return text.split('\n').filter(line => /^(not )?ok \d+ - /.test(line))
}

// 故意失败的用例必须隔离执行，防止错误退出码污染外层测试。对照 TAP 的测试状态、名称和顺序。
test('nodeTestFailureAndTimeout', { timeout: 15000 }, async t => {
  const cases = [
    "test('failure', t => t.assert.strictEqual(1, 2))",
    "test('plan', t => t.plan(1))",
    "test('timeout', { timeout: 10 }, (t, done) => { setTimeout(() => {}, 45) })",
    "test('twice', (t, done) => { done(); done() })",
    "test('mixed', (t, done) => { done(); return Promise.resolve() })",
    "test('recovered', async t => t.assert.ok(await Promise.resolve(true)))",
  ]
  const setup = "const test = require('node:test')\n"
  const native = spawnSync(process.execPath, ['--test-reporter=tap', '-e', setup + cases.join('\n')], {
    encoding: 'utf8', env: {}, timeout: 5000,
  })
  assert.equal(native.status, 1, native.stderr)
  const run = await sandbox()
  t.after(run.close)
  const result = JSON.parse(await run(setup + [
    "let logs = ''",
    'process.stdout.write = chunk => { logs += chunk; return true }',
    'await Promise.all([' + cases.join(',\n') + '])',
    'await new Promise(resolve => setImmediate(resolve))',
    ';[logs, process.exitCode]',
  ].join('\n'), true))
  assert.equal(statuses(native.stdout).length, cases.length)
  assert.deepEqual(statuses(result[0]), statuses(native.stdout))
  assert.equal(result[1], native.status)
})

// 成功、异常和超时都应在 after 钩子完成后恢复 t.mock，下一项测试必须看到原方法。
test('nodeTestMockLifetime', { timeout: 15000 }, async t => {
  const source = `
    const test = require('node:test')
    const object = { read() { return 1 } }
    const original = object.read
    const events = []
    const cases = ['success', 'failure', 'timeout'].map(name =>
      test(name, { timeout: 15 }, async t => {
        events.push([name, object.read === original, object.read()])
        t.mock.method(object, 'read', () => 2)
        t.after(() => events.push(['after', object.read === original, object.read()]))
        if (name === 'failure') throw new Error('expected failure')
        if (name === 'timeout') await new Promise(resolve => setTimeout(resolve, 60))
      })
    )
    cases.push(test('check', () => {
      events.push(['check', object.read === original, object.read()])
    }))
  `
  const output = "test.after(() => process.stdout.write('events=' + JSON.stringify(events) + '\\n'))"
  const native = spawnSync(process.execPath, ['--test-reporter=tap', '-e', source + output], {
    encoding: 'utf8', env: {}, timeout: 5000,
  })
  assert.equal(native.status, 1, native.stderr)
  assert.deepEqual(statuses(native.stdout), [
    'ok 1 - success', 'not ok 2 - failure', 'not ok 3 - timeout', 'ok 4 - check',
  ])
  const report = native.stdout.match(/^events=(.+)$/m)
  assert.ok(report, native.stdout)
  const expected = JSON.parse(report[1])
  assert.deepEqual(expected, [
    ['success', true, 1], ['after', false, 2],
    ['failure', true, 1], ['after', false, 2],
    ['timeout', true, 1], ['after', false, 2],
    ['check', true, 1],
  ])
  const run = await sandbox()
  t.after(run.close)
  const result = JSON.parse(await run(`
    let logs = ''
    process.stdout.write = chunk => { logs += chunk; return true }
    ${source}
    await Promise.all(cases)
    ;[events, process.exitCode, logs]
  `, true))
  assert.deepEqual(result[0], expected)
  assert.equal(result[1], native.status)
  assert.deepEqual(statuses(result[2]), statuses(native.stdout))
})
