// 在同一授权目录中复用依赖。两个文件执行顺序不固定，但结果流应按照传入的文件顺序报告。
function entry(label, extra) {
  return [
    "const { test } = require('node:test')",
    "const shared = require('./shared.cjs')",
    "const first = globalThis.isolatedFile === undefined && ++shared.count === 1",
    "globalThis.isolatedFile = '" + label + "'",
    "test('isolated " + label + "', async t => {",
    "  t.assert.equal(first, true)",
    "  t.assert.equal(require('./shared.cjs'), shared)",
    "  process.stdout.write('output ' + globalThis.isolatedFile + '\\n')",
    "})",
    extra,
  ].join('\n')
}

const fixtures = {
  'isolated/shared.cjs': 'module.exports = { count: 0 }',
  'isolated/first.cjs': entry('first', "test('later', { skip: 'pending' }, () => { throw Error('skipped test ran') })"),
  'isolated/second.cjs': entry('second', "test('intentional failure', t => t.assert.equal(1, 2, 'expected assertion'))"),
}

async function verify(require) {
  const assert = require('node:assert/strict')
  const { run } = require('node:test')
  const path = require('node:path')
  const files = ['first.cjs', 'second.cjs'].map(name => path.resolve('isolated', name))
  const launched = []
  const completed = []
  const ordered = []
  const output = []
  const summaries = []
  const plans = []
  let setup
  let failure
  const stream = run({
    files,
    isolation: 'process',
    concurrency: 2,
    async setup(source) {
      await Promise.resolve()
      setup = source
      source.on('test:dequeue', data => {
        if (data.entryFile === undefined) launched.push(data.file)
      })
    },
  })
  for await (const { type, data } of stream) {
    if (type === 'test:complete' && data.entryFile === undefined) {
      // 只检查两个文件已并发出队，不用耗时猜测哪一个应先完成。
      assert.deepEqual(launched, files)
      assert.equal(data.name, data.file)
      assert.equal(data.testNumber, files.indexOf(data.file) + 1)
      completed.push([data.testNumber, data.details.passed, data.details.error?.failureType])
    }
    if (type === 'test:pass' || type === 'test:fail') {
      assert.equal(data.file, data.entryFile)
      ordered.push([type, data.name, data.testNumber, data.testId, files.indexOf(data.entryFile), data.skip])
      if (type === 'test:fail') failure = data.details.error
    }
    if (type === 'test:stdout') {
      assert.equal(data.file, data.entryFile)
      output.push([files.indexOf(data.file), data.message])
    }
    if (type === 'test:summary') summaries.push(data)
    if (type === 'test:plan') plans.push([data.nesting, data.count])
  }
  assert.equal(setup, stream)
  assert.equal(globalThis.isolatedFile, undefined)
  assert.deepEqual(completed.sort((a, b) => a[0] - b[0]), [
    [1, true, undefined],
    [2, false, 'subtestsFailed'],
  ])
  assert.deepEqual(ordered, [
    ['test:pass', 'isolated first', 1, 1, 0, undefined],
    ['test:pass', 'later', 2, 2, 0, 'pending'],
    ['test:pass', 'isolated second', 3, 1, 1, undefined],
    ['test:fail', 'intentional failure', 4, 2, 1, undefined],
  ])
  assert.equal(failure.code, 'ERR_TEST_FAILURE')
  assert.equal(failure.failureType, 'testCodeFailure')
  assert.equal(failure.message, 'expected assertion')
  assert.equal(failure.cause.code, 'ERR_ASSERTION')
  assert.deepEqual(output, [[0, 'output first\n'], [1, 'output second\n']])
  assert.deepEqual(plans, [[0, 4]])
  assert.deepEqual(summaries.map(item => [item.file, item.entryFile, item.success, item.counts.tests]), [
    [files[0], files[0], true, 2],
    [files[1], files[1], false, 2],
    [undefined, undefined, false, 4],
  ])
  const counts = { ...summaries[2].counts }
  assert.deepEqual(counts, { tests: 4, failed: 1, passed: 2, cancelled: 0, skipped: 1, todo: 0, topLevel: 4, suites: 0 })
  return [counts.tests, counts.passed, counts.failed, counts.skipped]
}

export function isolatedTestCases() {
  return [{
    id: 'integration/test-file-isolation',
    filename: 'integration/test-file-isolation.cjs',
    category: 'integration',
    mode: 'files',
    modules: ['node:test'],
    apis: ['node:test.run'],
    verifiedApis: ['node:test.run'],
    verificationTypes: { 'node:test.run': 'call' },
    source: 'return await (' + verify.toString() + ')(require)',
    fixtures: Object.entries(fixtures).map(([path, source]) => ({
      path, base64: Buffer.from(source).toString('base64'),
    })),
  }]
}
