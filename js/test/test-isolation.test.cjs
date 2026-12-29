const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const sandbox = require('./sandbox.cjs')

async function testFileTransport(sources, script) {
  const child = await sandbox(sources, {}, { memoryFileSystem: true, testFileIsolation: false })
  try {
    return { code: 0, value: await child(script, true) }
  } catch (error) {
    if (!Number.isInteger(error.exitCode)) throw error
    return { code: error.exitCode }
  } finally {
    child.close()
  }
}

// 同一份契约还在 Android 独立系统会话与原生 Node.js 子进程执行。
test('isolatedMemoryProjects', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true, testFileTransport })
  t.after(run.close)
  const contract = fs.readFileSync(path.join(__dirname, 'host-contracts/parity-memory-test-isolation.js'), 'utf8')
  assert.equal(await run(contract, true), 'ok')
})

// 在两个文件中分别导入本地 ESM 与 npm 包。未使用的文件不进入子会话。
test('isolatedDiscoveryAndDependencies', async t => {
  const files = {
    'cases/a.test.mjs': [
      "import test from 'node:test'",
      "import value from './value.mjs'",
      "test('module', t => {",
      "  t.assert.equal(value, 42)",
      "  t.assert.equal(import.meta.main, true)",
      "  t.assert.equal(process.cwd(), '/cases')",
      "  t.assert.equal(process.env.PROOF, '42')",
      "  t.assert.equal(process.env.OUTSIDE, undefined)",
      "  t.assert.equal(process.env.NODE_TEST_CONTEXT, 'child-v8')",
      "  t.assert.equal(process.env.NODE_TEST_WORKER_ID, '1')",
      "  t.assert.equal(process.argv[2], 'sample')",
      '})',
    ].join('\n'),
    'cases/value.mjs': 'export default await Promise.resolve(42)',
    'cases/b.test.cjs': [
      "require('node:test')('package', t => {",
      "  t.assert.equal(process.env.NODE_TEST_WORKER_ID, '2')",
      "  t.assert.equal(require.main, module)",
      "  t.assert.equal(require('fixture').answer, 42)",
      '})',
    ].join('\n'),
    'cases/node_modules/fixture/package.json': '{"main":"lib/data.json"}',
    'cases/node_modules/fixture/lib/data.json': '{"answer":42}',
    'cases/unrelated.js': "throw Error('unexpected file')",
  }
  for (const memoryFileSystem of [false, true]) {
    const sent = []
    const run = await sandbox(files, {}, {
      memoryFileSystem,
      testFileTransport(sources, script) {
        sent.push(Object.keys(sources).sort())
        return testFileTransport(sources, script)
      },
    })
    t.after(run.close)
    const result = await run([
      "process.env.OUTSIDE = 'outside'",
      'const events = []',
      "const options = { cwd: 'cases', env: { PROOF: 42 }, argv: ['sample'], concurrency: 2 }",
      "for await (const { type, data } of require('node:test').run(options)) {",
      "  if (type === 'test:fail') throw data.details.error",
      "  if (type === 'test:pass') events.push(data.name)",
      '}',
      'return events',
    ].join('\n'), true)
    assert.deepEqual(JSON.parse(result), ['module', 'package'])
    assert.deepEqual(sent.sort(), [
      ['cases/a.test.mjs', 'cases/value.mjs'],
      ['cases/b.test.cjs', 'cases/node_modules/fixture/lib/data.json', 'cases/node_modules/fixture/package.json'],
    ])
  }
})

// 文件顶层异常和显式退出只影响该文件，后续文件的测试与输出仍按输入顺序交付。
test('isolatedEntryFailures', async t => {
  const run = await sandbox({
    'error.js': 'throw new Error("entry failed")',
    'exit.js': 'process.exit(7)',
    'last.js': "console.log('independent'); require('node:test')('last', t => t.assert.ok(true))",
  }, {}, { testFileTransport })
  t.after(run.close)
  const result = await run([
    "const files = ['error.js', 'exit.js', 'last.js']",
    'const events = []',
    "for await (const { type, data } of require('node:test').run({ files, concurrency: 1 })) {",
    "  if (type === 'test:pass') events.push(data.name)",
    "  if (type === 'test:stdout') events.push(data.message)",
    "  if (type === 'test:fail') events.push(data.details.error.exitCode)",
    "  if (type === 'test:summary' && !data.file) events.push(data.counts.failed, data.counts.tests)",
    '}',
    'return events',
  ].join('\n'), true)
  assert.deepEqual(JSON.parse(result), [1, 7, 'independent\n', 'last', 2, 3])
})

// 读取和执行阶段都可取消，迟到的主机响应不会继续读文件、开启新会话或覆盖取消结果。
test('abortPendingTestFile', { timeout: 5000 }, async t => {
  for (const reading of [true, false]) {
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const calls = []
    const block = () => {
      calls.push('start')
      started.resolve()
      return pending.promise
    }
    const run = await sandbox(reading ? {} : { 'test.js': '' }, {
      lstat: block,
      readFile() { calls.push('read') },
      waiting: () => started.promise,
    }, { testFileAccess: true, testFileTransport: block })
    t.after(run.close)
    const result = await run([
      'const controller = new AbortController()',
      "const stream = require('node:test').run({ files: ['test.js'], signal: controller.signal })",
      'await host.waiting()',
      'controller.abort()',
      'const events = []',
      'for await (const { type, data } of stream) {',
      "  if (type === 'test:fail') events.push(data.details.error.name, data.details.error.failureType)",
      "  if (type === 'test:summary') events.push(data.counts.cancelled)",
      '}',
      'return events',
    ].join('\n'), true)
    assert.deepEqual(JSON.parse(result), ['AbortError', 'testAborted', 1])
    pending.resolve(reading ? { mode: 0o100644 } : { code: 0 })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['start'])
  }
})
