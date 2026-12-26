const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const v8 = require('node:v8')
const { createRequire } = require('node:module')
const load = createRequire(path.resolve('entry.cjs'))
const source = `'use strict'
const __nodeCoverage = '🪶'
function choose(flag) {
  if (flag) return __nodeCoverage
  else return 'other'
}
function unused() {}
module.exports = { choose, unused, argc: arguments.length }
`
const esm = 'export const triple = value => value * 3'
fs.writeFileSync('counter.cjs', source)
fs.writeFileSync('worker.mjs', esm)
const common = load('./counter.cjs')
const { triple } = await import(pathToFileURL(path.resolve('worker.mjs')).href)
assert.equal(common.argc, 5)
assert.equal(common.choose(true), '🪶')
assert.equal(triple(4), 12)
assert.equal(v8.takeCoverage(), undefined)

function reports() {
  return fs.readdirSync('coverage').filter(name => /^coverage-\d+-\d+-\d+\.json$/.test(name))
    .map(name => JSON.parse(fs.readFileSync('coverage/' + name, 'utf8')))
    .sort((a, b) => a.timestamp - b.timestamp)
}
function find(report, name) {
  return report.result.find(row => row.url === pathToFileURL(path.resolve(name)).href)
}
function entry(script, name) {
  return script.functions.find(fn => fn.functionName === name)
}
const [first] = reports()
assert.equal(typeof first.timestamp, 'number')
const row = find(first, 'counter.cjs')
assert.equal(typeof row.scriptId, 'string')
const choose = entry(row, 'choose')
assert.equal(choose.isBlockCoverage, true)
assert.equal(choose.ranges[0].count, 1)
assert.equal(choose.ranges[0].startOffset, source.indexOf('function choose'))
assert.equal(choose.ranges[0].endOffset, source.indexOf('\nfunction unused'))
assert.equal(choose.ranges[1].count, 0)
assert.equal(entry(row, 'unused').ranges[0].count, 0)
const arrow = entry(find(first, 'worker.mjs'), 'triple').ranges[0]
assert.equal(arrow.count, 1)
assert.equal(esm.slice(arrow.startOffset, arrow.endOffset), 'value => value * 3')

// 同一模块再次加载仍命中缓存。后续快照只包含本次增量；未执行时不重复上报项目文件。
assert.equal(load('./counter.cjs'), common)
assert.equal(common.choose(false), 'other')
assert.equal(common.choose(false), 'other')
await new Promise(resolve => setTimeout(resolve, 10))
v8.takeCoverage()
const [, second] = reports()
const delta = find(second, 'counter.cjs')
assert.equal(delta.scriptId, row.scriptId)
assert.equal(entry(delta, 'choose').ranges[0].count, 2)
assert.equal(entry(delta, 'unused'), undefined)
assert.equal(find(second, 'worker.mjs'), undefined)
await new Promise(resolve => setTimeout(resolve, 10))
v8.takeCoverage()
const all = reports()
assert.equal(all.length, 3)
assert.equal(find(all[2], 'counter.cjs'), undefined)
assert.equal(find(all[2], 'worker.mjs'), undefined)
'ok'
