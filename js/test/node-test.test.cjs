const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

function statuses(text) {
  return text.split('\n').filter(line => /^(not )?ok \d+ - /.test(line))
}

// 原生独立进程生成快照，逐字节对照内存卷输出，再用新会话读取并核对错误和命名。
test('nodeTestSnapshotRoundTrip', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-snapshot-'))
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }))
  const source = `
    const { test, snapshot } = require('node:test')
    const assert = require('node:assert/strict')
    snapshot.setResolveSnapshotPath(() => 'sample.snapshot')
    const transforms = [value => JSON.stringify(value, null, 2)]
    snapshot.setDefaultSnapshotSerializers(transforms)
    transforms[0] = () => 'changed'
    const escaped = String.fromCharCode(96, 36, 123) + 'value}'
    const cases = [
      test('sample', t => {
        t.plan(3)
        t.assert.snapshot({ text: "back\\\\slash" })
        t.assert.snapshot('text', { serializers: [String, s => s.toUpperCase()] })
        t.assert.fileSnapshot({ count: 2 }, 'files/value.json')
      }),
      test('a' + escaped, t => {
        t.assert.snapshot(escaped, { serializers: [] })
      }),
      test('validation', t => {
        assert.throws(() => t.assert.fileSnapshot(1, null), { code: 'ERR_INVALID_ARG_TYPE' })
        assert.throws(() => t.assert.snapshot(1, { serializers: [0] }), { code: 'ERR_INVALID_ARG_TYPE' })
        const cause = new Error('serializer')
        assert.throws(() => t.assert.snapshot(1, { serializers: [() => { throw cause }] }),
          error => error.code === 'ERR_INVALID_STATE' && error.cause === cause && error.input === 1)
      }),
    ]
  `
  const native = update => spawnSync(process.execPath, [
    '--test-reporter=tap', ...(update ? ['--test-update-snapshots'] : []), '-e', source,
  ], { cwd: directory, encoding: 'utf8', env: {}, timeout: 5000 })
  const generated = native(true)
  assert.equal(generated.status, 0, generated.stdout + generated.stderr)
  const expected = ['sample.snapshot', 'files/value.json'].map(name => fs.readFileSync(path.join(directory, name), 'utf8'))
  const checked = native(false)
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  for (const update of [true, false]) {
    const run = await sandbox({}, {}, { memoryFileSystem: true })
    t.after(run.close)
    const result = JSON.parse(await run(`
      let logs = ''
      process.stdout.write = chunk => { logs += chunk; return true }
      const fs = require('node:fs')
      if (${update}) process.execArgv.push('--test-update-snapshots')
      else {
        fs.mkdirSync('files')
        fs.writeFileSync('sample.snapshot', ${JSON.stringify(expected[0])})
        fs.writeFileSync('files/value.json', ${JSON.stringify(expected[1])})
      }
      ${source}
      await Promise.all(cases)
      await new Promise(resolve => setImmediate(resolve))
      ;[logs, process.exitCode, fs.readFileSync('sample.snapshot', 'utf8'), fs.readFileSync('files/value.json', 'utf8')]
    `, true))
    assert.equal(result[1] ?? 0, 0, result[0])
    assert.deepEqual(statuses(result[0]), statuses(checked.stdout))
    assert.deepEqual(result.slice(2), expected)
  }
})

// 只解析字面量条目。快照中的语句和模板表达式不能在测试会话中执行。
test('nodeTestSnapshotInvalidData', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = JSON.parse(await run(`
    const fs = require('node:fs')
    const test = require('node:test')
    const assert = require('node:assert/strict')
    test.snapshot.setResolveSnapshotPath(() => 'invalid.snapshot')
    let logs = ''
    process.stdout.write = chunk => { logs += chunk; return true }
    await test('invalid', t => {
      assert.throws(() => t.assert.snapshot(1), error =>
        error.code === 'ERR_INVALID_STATE' && error.filename === 'invalid.snapshot' && error.cause.code === 'ENOENT')
      fs.writeFileSync('invalid.snapshot', "globalThis.executed = true")
      assert.throws(() => t.assert.snapshot(2), { code: 'ERR_INVALID_STATE' })
      const tick = String.fromCharCode(96)
      fs.writeFileSync('invalid.snapshot', "exports['invalid 3'] = " + tick + '$' + '{globalThis.executed = true}' + tick)
      assert.throws(() => t.assert.snapshot(3), error => error.cause.message.includes('Malformed snapshot file'))
      fs.writeFileSync('invalid.snapshot', "exports['invalid 4'] = 'mismatch'")
      assert.throws(() => t.assert.snapshot(4), { code: 'ERR_ASSERTION' })
      assert.throws(() => t.assert.snapshot(5), { code: 'ERR_INVALID_STATE', snapshot: 'invalid 5' })
    })
    ;[logs, process.exitCode, globalThis.executed]
  `, true))
  assert.equal(result[1] ?? 0, 0, result[0])
  assert.equal(result[2], null)
})

// 默认模式下用会话注册的只读资源验证异步读取，未等待的断言失败也须影响最终结果。
test('nodeTestSnapshotAsyncFiles', async t => {
  const run = await sandbox({}, {}, {
    wasmFiles: {
      'fixture.txt': () => Buffer.from('42'),
      'test.snapshot': () => Buffer.from("exports['match 1'] = '\\n42\\n'"),
    },
  })
  t.after(run.close)
  const result = JSON.parse(await run(`
    const test = require('node:test')
    test.snapshot.setResolveSnapshotPath(() => 'test.snapshot')
    let logs = ''
    process.stdout.write = chunk => { logs += chunk; return true }
    await test('match', t => {
      t.assert.fileSnapshot(42, 'fixture.txt')
      t.assert.snapshot(42)
    })
    await test('mismatch', t => {
      t.assert.fileSnapshot(41, 'fixture.txt')
    })
    ;[logs, process.exitCode]
  `, true))
  assert.deepEqual(statuses(result[0]), ['ok 1 - match', 'not ok 2 - mismatch'], result[0])
  assert.equal(result[1], 1)
})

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
