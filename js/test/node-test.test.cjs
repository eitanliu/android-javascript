const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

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
  const statuses = text => text.split('\n').filter(line => /^(not )?ok \d+ - /.test(line))
  assert.equal(statuses(native.stdout).length, cases.length)
  assert.deepEqual(statuses(result[0]), statuses(native.stdout))
  assert.equal(result[1], native.status)
})
