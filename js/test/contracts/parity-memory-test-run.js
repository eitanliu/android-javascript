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
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}
'ok'
