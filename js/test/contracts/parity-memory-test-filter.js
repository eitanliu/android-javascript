const assert = require('node:assert/strict')
const { run } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const directory = fs.mkdtempSync('filters-')
try {
  // 未选中的测试若执行就会失败。套件名和测试名用空格拼接，跳过匹配优先。
  const file = path.resolve(directory, 'filter.cjs')
  fs.writeFileSync(file, [
    "const { test, describe, it } = require('node:test')",
    "test('outside', () => { throw Error('outside') })",
    "describe('suite', () => {",
    "  it.only('first', () => {})",
    "  it.only('excluded', () => { throw Error('excluded') })",
    "  it('plain', () => { throw Error('plain') })",
    "})",
    "test.only('final', () => {})",
  ].join('\n'))
  const base = { files: [file], isolation: 'none' }
  assert.throws(() => run({ ...base, testNamePatterns: [1] }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => run({ ...base, testSkipPatterns: '[' }), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => run({ ...base, only: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  const events = run({
    ...base, only: true,
    testNamePatterns: [/^suite (first|excluded|plain)$/, '/^FINAL$/i'],
    testSkipPatterns: 'excluded',
  })
  const names = []
  let summary
  for await (const { type, data } of events) {
    if (type === 'test:pass') names.push([data.name, data.testNumber, data.nesting])
    if (type === 'test:summary') summary = data
  }
  assert.deepEqual(names, [['first', 1, 1], ['suite', 1, 0], ['final', 2, 0]])
  assert.equal(summary.success, true)
  assert.deepEqual({ ...summary.counts }, {
    tests: 2, passed: 2, failed: 0, suites: 1, cancelled: 0, skipped: 0, todo: 0, topLevel: 2,
  })
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}
'ok'
