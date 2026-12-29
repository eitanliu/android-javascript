const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

async function withCoverage(sources, verify) {
  const run = await sandbox(sources, {}, { coverageDirectory: 'coverage', memoryFileSystem: true })
  try {
    await verify(source => run(source, true))
  } finally {
    run.close()
  }
}

const snapshot = `
  const fs = require('node:fs')
  require('node:v8').takeCoverage()
  const file = fs.readdirSync('coverage').sort().at(-1)
  return JSON.parse(fs.readFileSync('coverage/' + file, 'utf8')).result
`

// 非命中分支保持零次。嵌套的 switch、catch 和 finally 不能改变返回值、异常或穿透执行。
test('nestedCoverageRanges', async () => {
  const source = `
    'use strict'
    const __nodeCoverage = 11
    module.exports = function choose(item) {
      try {
        switch (item) {
          case 0: return __nodeCoverage
          case 1:
          case 2: throw Error('caught')
          default: return 'unused'
        }
      } catch (error) {
        return error.message
      } finally {
        globalThis.finishes++
      }
    }
  `
  await withCoverage({ 'test.cjs': source }, async run => {
    const result = await run(`
      globalThis.finishes = 0
      const choose = require('./test.cjs')
      return [choose(0), choose(1), choose(2), finishes]
    `)
    assert.deepEqual(JSON.parse(result), [11, 'caught', 'caught', 3])
    const [file] = JSON.parse(await run(snapshot))
    const { ranges } = file.functions.find(fn => fn.functionName === 'choose')
    assert.deepEqual(ranges.map(row => row.count), [3, 1, 2, 0, 2])
    assert.equal(source.slice(ranges[3].startOffset, ranges[3].endOffset), "return 'unused'")
    for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i].startOffset > ranges[i - 1].startOffset)
  })
})

// 卷写入会清掉加载计划。重新编译同一份源码仍共用脚本编号，文件内容更换后单独计数。
test('recompiledModuleCoverage', async () => {
  const source = 'module.exports = function count() { return 1 }'
  await withCoverage({ 'count.cjs': source }, async run => {
    const output = await run(`
      const fs = require('fs')
      const file = require.resolve('./count.cjs')
      const a = require(file)
      fs.writeFileSync('unrelated', 'text')
      delete require.cache[file]
      const b = require(file)
      fs.writeFileSync(file, 'module.exports = function count() { return 2 }')
      delete require.cache[file]
      const c = require(file)
      return [a(), b(), c()]
    `)
    assert.deepEqual(JSON.parse(output), [1, 1, 2])
    const files = JSON.parse(await run(snapshot))
    assert.equal(files.length, 2)
    assert.notEqual(files[0].scriptId, files[1].scriptId)
    assert.deepEqual(files.map(file => file.functions.map(fn => fn.ranges[0].count)), [[2, 2], [1, 1]])
  })
})

// 手工编译与类型擦除后的模块沿用项目 URL，不把源码和内部钩子键写入覆盖报告。
test('typedAndManualCoverage', async () => {
  await withCoverage({
    'helper.cts': 'module.exports = function step(n: number) { return n + 1 }',
    'calc file.mts': 'export const twice = (n: number) => n * 2',
  }, async run => {
    const value = await run(`
      const Module = require('node:module')
      const manual = new Module('manual')
      manual._compile('module.exports = function add(n) { return n + 2 }', '/manual.cjs')
      const { twice } = await import('file:///calc%20file.mts')
      return twice(manual.exports(require('./helper.cts')(18)))
    `)
    assert.equal(value, '42')
    const files = JSON.parse(await run(snapshot))
    assert.deepEqual(files.map(file => file.url).sort(), ['file:///calc%20file.mts', 'file:///helper.cts', 'file:///manual.cjs'])
    for (const file of files) assert.deepEqual(file.functions.map(fn => fn.ranges[0].count), [1, 1])
  })
})
