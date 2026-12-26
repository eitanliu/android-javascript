const assert = require('node:assert/strict')
const Module = require('node:module')
const { pathToFileURL } = require('node:url')
const { SourceMap, findSourceMap } = Module

// 直接构造时保留相对来源。显式无源段仍然有生成位置，不能套用上一段的原始位置。
const payload = {
  version: 3, sources: ['plain.ts'], sourceRoot: '../src/', names: ['lookup'], mappings: 'EAAAA,E,GAEI;A;EAAC',
}
const lengths = [10, 0, 3]
const map = new SourceMap(payload, { lineLengths: lengths })
assert.equal(map.constructor.name, 'SourceMap')
assert.deepEqual(map.findEntry(0, 1), {})
assert.deepEqual(map.findEntry(0, 2), {
  generatedLine: 0, generatedColumn: 2, originalSource: 'plain.ts', originalLine: 0, originalColumn: 0, name: 'lookup',
})
assert.deepEqual(map.findEntry(0, 6), {
  generatedLine: 0, generatedColumn: 4, originalSource: undefined,
  originalLine: undefined, originalColumn: undefined, name: undefined,
})
assert.deepEqual(map.findOrigin(1, 7), {})
assert.deepEqual(map.findOrigin(3, 1), {})
assert.deepEqual(map.findOrigin(4, 9), { name: 'lookup', fileName: 'plain.ts', lineNumber: 4, columnNumber: 12 })
assert.deepEqual(map.findEntry(3, 0), map.findEntry(2, 2))
assert.deepEqual(map.findEntry(-1, 5), {})
assert.deepEqual(map.findEntry(0, NaN), map.findEntry(0, 7))
const first = map.findEntry(0, 2)
first.originalSource = 'changed.ts'
map.payload.sources[0] = 'changed.ts'
map.lineLengths[0] = 1
assert.equal(map.findEntry(0, 2).originalSource, 'plain.ts')
assert.equal(map.payload.sources[0], 'plain.ts')
assert.deepEqual(map.lineLengths, lengths)

// 分区可以打乱顺序，列偏移只影响各区首行。跨区查询按位置选取最后一个已开始的段。
const indexed = new SourceMap({
  version: 3,
  sections: [
    { offset: { line: 3, column: 5 }, map: { ...payload, mappings: 'KACGA;EACC', sources: ['last.ts'], names: ['last'] } },
    { offset: { line: 1, column: 4 }, map: { ...payload, mappings: 'CACE;GACEA', sources: ['first.ts'], names: ['first'] } },
  ],
})
assert.deepEqual(indexed.findEntry(1, 4), {})
assert.deepEqual(indexed.findOrigin(2, 6), { name: undefined, fileName: 'first.ts', lineNumber: 2, columnNumber: 3 })
assert.deepEqual(indexed.findOrigin(4, 10), { name: 'first', fileName: 'first.ts', lineNumber: 4, columnNumber: 11 })
assert.deepEqual(indexed.findOrigin(4, 11), { name: 'last', fileName: 'last.ts', lineNumber: 2, columnNumber: 4 })
assert.deepEqual(indexed.findEntry(4, 2), {
  generatedLine: 4, generatedColumn: 2, originalSource: 'last.ts', originalLine: 2, originalColumn: 4, name: 'last',
})
const shuffled = new SourceMap({ sources: ['a'], mappings: 'UAAA,FAAE,FAAE' })
assert.equal(shuffled.findEntry(0, 6).originalColumn, 4)
assert.equal(shuffled.findEntry(0, 10).originalColumn, 0)
const duplicate = new SourceMap({ ...payload, mappings: 'AAAA,CAAAA,AAEEC' })
assert.equal(duplicate.findEntry(0, 1).originalLine, 2)
assert.equal(new SourceMap({ ...payload, mappings: 'AAAB' }).findEntry(0, 0).originalColumn, -2147483648)
assert.equal(new SourceMap({ ...payload, mappings: 'AAAC;E' }).findEntry(1, 2).originalColumn, 1)
assert.deepEqual(new SourceMap({ ...payload, mappings: ';;;;' }).findEntry(1, 0), {})
for (const invalid of [undefined, null, 1, false, 'string', []]) {
  assert.throws(() => new SourceMap(invalid), { code: 'ERR_INVALID_ARG_TYPE' })
}
for (const invalid of [{}, { sources: [] }, { sections: [{}] }]) {
  assert.throws(() => new SourceMap(invalid), TypeError)
}

// 由加载器登记的映射要先解析 sourceRoot。文件名与 file: URL 指向同一映射，不访问网络。
const previous = Module.getSourceMapsSupport()
try {
  Module.setSourceMapsSupport(true)
  const file = require('node:path').resolve('mapped-ranges.cjs')
  const module = new Module(file)
  module.filename = file
  const embedded = { ...payload, mappings: 'AAAA', sourceRoot: './source/', sources: ['file name.ts'] }
  const source = 'module.exports = 1\r\n//# sourceMappingURL=data:application/json;base64,' +
    Buffer.from(JSON.stringify(embedded)).toString('base64') + '\n'
  module._compile(source, file)
  const stored = findSourceMap(file)
  assert.equal(stored, findSourceMap(pathToFileURL(file).href))
  assert.equal(stored.payload.sourceRoot, '')
  assert.equal(stored.findEntry(0, 0).originalSource, new URL('source/file name.ts', pathToFileURL(file)).href)
  assert.deepEqual(stored.lineLengths, source.split('\n').map(line => line.length))
  assert.equal(findSourceMap('node:fs'), undefined)
  assert.equal(findSourceMap(null), undefined)
} finally {
  Module.setSourceMapsSupport(previous.enabled, previous)
}
'ok'
