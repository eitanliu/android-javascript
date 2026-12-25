const assert = require('node:assert/strict')
const reporters = require('node:test/reporters')
const { Transform } = require('node:stream')
assert.deepEqual(Object.keys(reporters), ['dot', 'junit', 'spec', 'tap', 'lcov'])
const first = { name: 'one#x', nesting: 0, testNumber: 1, details: { duration_ms: 1.5, type: 'test' } }
const second = { name: 'two', nesting: 0, testNumber: 2, details: { duration_ms: 0, type: 'test' }, skip: 'later' }
const events = [
  { type: 'test:start', data: first },
  { type: 'test:pass', data: first },
  { type: 'test:start', data: second },
  { type: 'test:pass', data: second },
  { type: 'test:diagnostic', data: { nesting: 0, message: 'a--b' } },
  { type: 'test:plan', data: { nesting: 0, count: 2 } },
]
async function collect(source) {
  let text = ''
  for await (const chunk of source) text += chunk
  return text
}

// 同一事件流对照三种异步生成器和两种转换流，核对格式、转义和结束标志。
assert.equal(await collect(reporters.dot(events)), '..\n')
assert.equal(await collect(reporters.tap(events)), [
  'TAP version 13', '# Subtest: one\\#x', 'ok 1 - one\\#x', '  ---', '  duration_ms: 1.5', "  type: 'test'", '  ...',
  '# Subtest: two', 'ok 2 - two # SKIP later', '  ---', '  duration_ms: 0', "  type: 'test'", '  ...', '# a--b', '1..2', '',
].join('\n'))
assert.equal(await collect(reporters.junit(events)), [
  '<?xml version="1.0" encoding="utf-8"?>', '<testsuites>',
  '\t<testcase name="one#x" time="0.001500" classname="test"/>',
  '\t<testcase name="two" time="0.000000" classname="test">',
  '\t\t<skipped type="skipped" message="later"/>', '\t</testcase>',
  '\t<!-- a&#45;&#45;b -->', '</testsuites>', '',
].join('\n'))
const spec = reporters.spec()
assert.ok(spec instanceof Transform)
assert.equal(spec.writableObjectMode, true)
for (const event of events) spec.write(event)
spec.end()
assert.equal(await collect(spec), '✔ one#x (1.5ms)\n﹣ two # later\nℹ a--b\n')

// 行号排序不应改写输入。匿名函数、未命中分支和覆盖总数均按原始计数输出。
const file = {
  path: '/work/a.js', lines: [{ line: 3, count: 0 }, { line: 2, count: 1 }],
  functions: [{ line: 1, count: 2 }], branches: [{ line: 3, count: 0 }],
  totalFunctionCount: 1, coveredFunctionCount: 1, totalBranchCount: 1, coveredBranchCount: 0,
  totalLineCount: 2, coveredLineCount: 1,
}
const lcov = new reporters.lcov()
assert.ok(lcov instanceof Transform)
lcov.write(events[0])
lcov.end({ type: 'test:coverage', data: { summary: { workingDirectory: '/work', files: [file] } } })
assert.equal(await collect(lcov), [
  'TN:', 'SF:a.js', 'FN:1,anonymous_0', 'FNDA:2,anonymous_0', 'FNF:1', 'FNH:1',
  'BRDA:3,0,0,0', 'BRF:1', 'BRH:0', 'DA:2,1', 'DA:3,0', 'LH:1', 'LF:2', 'end_of_record', '',
].join('\n'))
assert.equal(file.lines[0].line, 3)

// 失败发生在嵌套子项，父节点汇总其失败和待办。系统主机名和时间戳因执行端而异。
const outer = { name: 'outer', nesting: 0, testNumber: 1, details: { duration_ms: 2, type: 'suite' } }
const error = Object.assign(new TypeError('bad'), { stack: 'TypeError: bad\n    at example:2:4', code: 'ERR_TEST' })
const failed = { name: 'fail', nesting: 1, testNumber: 1, todo: true, details: { duration_ms: 1, type: 'test', error } }
const nested = [
  { type: 'test:start', data: outer },
  { type: 'test:start', data: failed },
  { type: 'test:fail', data: failed },
  { type: 'test:pass', data: outer },
  { type: 'test:summary', data: {} },
]
const xml = await collect(reporters.junit(nested))
assert.match(xml, /<testsuite name="outer" time="0.002000" disabled="0" errors="0" tests="1" failures="1" skipped="1"/)
assert.match(xml, /<failure type="ERR_TEST" message="bad">/)
const tap = await collect(reporters.tap(nested))
assert.match(tap, /    not ok 1 - fail # TODO/)
assert.match(tap, /      stack: \|-\n        example:2:4/)
assert.match(await collect(reporters.dot(nested)), /^X\.\n\nFailed tests:/)
'ok'
