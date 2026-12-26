const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { run } = require('node:test')

// 保持默认隔离模式。两个入口都导入同一个可变模块，文件内缓存命中，文件间与父会话相互独立。
const root = fs.mkdtempSync('isolated-')
const files = ['first.cjs', 'second.cjs'].map(name => path.resolve(root, name))
globalThis.isolationMarker = 'parent'
try {
  fs.writeFileSync(path.resolve(root, 'counter.cjs'), 'module.exports = { count: 0 }')
  for (const [index, file] of files.entries()) {
    fs.writeFileSync(file, [
      "const test = require('node:test')",
      "const counter = require('./counter.cjs')",
      "const previous = globalThis.isolationMarker",
      "globalThis.isolationMarker = 'file " + index + "'",
      "test('same name', t => {",
      "  t.assert.equal(previous, undefined)",
      "  t.assert.equal(++counter.count, 1)",
      "  t.assert.equal(require('./counter.cjs'), counter)",
      "  process.stdout.write(globalThis.isolationMarker + '\\n')",
      "})",
    ].join('\n'))
  }
  const schedule = []
  const output = []
  const passed = []
  const summaries = []
  let setup
  const stream = run({
    files,
    concurrency: 1,
    setup(source) {
      setup = source
      source.on('test:stdout', event => output.push([event.file, event.entryFile, event.message]))
    },
  })
  for await (const { type, data } of stream) {
    if (data.entryFile === undefined && files.includes(data.file)) {
      assert.equal(data.name, data.file)
      assert.equal(data.nesting, 0)
      assert.equal(data.parentId, 0)
      schedule.push([type, data.testId])
      if (type === 'test:complete') assert.equal(data.details.passed, true)
    }
    if (type === 'test:pass') passed.push([data.name, data.testId, data.testNumber, data.entryFile])
    if (type === 'test:summary') summaries.push([data.file, data.entryFile, data.success, data.counts.passed])
  }
  assert.equal(setup, stream)
  assert.equal(globalThis.isolationMarker, 'parent')
  assert.deepEqual(schedule, [
    ['test:enqueue', 1], ['test:dequeue', 1], ['test:enqueue', 2],
    ['test:complete', 1], ['test:dequeue', 2], ['test:complete', 2],
  ])
  assert.deepEqual(output, files.map((file, i) => [file, file, 'file ' + i + '\n']))
  assert.deepEqual(passed, files.map((file, i) => ['same name', 1, i + 1, file]))
  assert.deepEqual(summaries, [
    [files[0], files[0], true, 1],
    [files[1], files[1], true, 1],
    [undefined, undefined, true, 2],
  ])

  // 普通脚本的输出早于文件执行完成，执行完成早于按序报告结果。
  const plain = path.resolve(root, 'plain.cjs')
  const stopped = path.resolve(root, 'stop.cjs')
  const errors = path.resolve(root, 'errors.cjs')
  fs.writeFileSync(plain, 'process.stdout.write(process.env.PROBE + ":" + process.argv[2] + "\\n")')
  fs.writeFileSync(stopped, 'process.exit(7)')
  fs.writeFileSync(errors, [
    "require('node:test')('fails', () => {",
    "  throw new TypeError('outer', { cause: new RangeError('inner') })",
    '})',
  ].join('\n'))
  const sequence = []
  const options = {
    files: [plain, stopped, errors], concurrency: 1, env: { PROBE: 'sample' }, argv: ['arg'],
    async setup() {
      await Promise.resolve()
      sequence.push('ready')
    },
  }
  for await (const { type, data } of run(options)) {
    if (type === 'test:stdout') sequence.push(data.message)
    if (data.name === plain || data.name === stopped) sequence.push(type)
    const error = data.details?.error
    if (type === 'test:fail' && data.name === stopped) {
      assert.equal(error.exitCode, 7)
      assert.equal(error.cause, 'test failed')
      assert.equal(error.stack, undefined)
    }
    if (type === 'test:fail' && data.name === 'fails') {
      assert.ok(error.cause instanceof TypeError)
      assert.ok(error.cause.cause instanceof RangeError)
      sequence.push(error.cause.cause.message)
    }
  }
  assert.deepEqual(sequence, [
    'ready', 'test:enqueue', 'test:dequeue', 'test:enqueue', 'sample:arg\n',
    'test:complete', 'test:start', 'test:pass', 'test:dequeue', 'test:complete', 'test:start', 'test:fail', 'inner',
  ])

  const controller = new AbortController()
  controller.abort(new RangeError('cancel file'))
  const cancelled = []
  for await (const { type, data } of run({ files: [plain], signal: controller.signal })) {
    if (type === 'test:fail') {
      assert.equal(data.details.error, controller.signal.reason)
      cancelled.push(data.details.error.failureType)
    }
    if (type === 'test:summary') cancelled.push(data.counts.cancelled)
  }
  assert.deepEqual(cancelled, ['testAborted', 1])
} finally {
  delete globalThis.isolationMarker
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
