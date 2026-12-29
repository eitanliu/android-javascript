const assert = require('node:assert/strict')
const { test } = require('node:test')
const { zstdCompressSync, zstdDecompressSync, constants } = require('node:zlib')
const sandbox = require('./sandbox.cjs')

// 跨越多个 128 KiB 块的重复内容需要读取真实历史窗口。普通帧保持纯 JS 解码，不能初始化 WASM。
test('zstdReadsAcrossPreviousBlocks', async t => {
  const run = await sandbox({}, {}, { experimentalStreamIter: true })
  t.after(run.close)
  const block = Buffer.alloc(192 * 1024)
  let state = 42
  for (let i = 0; i < block.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    block[i] = state >>> 24
  }
  const expected = Buffer.concat([block, block, block])
  const compressed = zstdCompressSync(expected, { params: { [constants.ZSTD_c_compressionLevel]: 5 } })
  assert.ok(compressed.length < block.length * 2)
  const value = await run(`
    const { bytes, pull } = require('node:stream/iter')
    const { decompressZstd } = require('node:zlib/iter')
    const data = Buffer.from('${compressed.toString('base64')}', 'base64')
    function* chunks() {
      for (let i = 0; i < data.length; i += 8009) yield [data.subarray(i, i + 8009)]
    }
    return Buffer.from(await bytes(pull(chunks(), decompressZstd()))).toString('base64')
  `, true)
  assert.deepEqual(Buffer.from(value, 'base64'), expected)
  assert.deepEqual(run.codecRequests, [])
})

// 原始字典没有编号。缺字典时回指尚未建立的窗口必须报错，不能用零填充产生等长的错误内容。
test('zstdRejectsUninitializedHistory', async t => {
  const run = await sandbox({}, {}, { experimentalStreamIter: true })
  t.after(run.close)
  const dictionary = Buffer.from(Array.from({ length: 1000 }, (_, i) =>
    i.toString(36) + '-' + String.fromCharCode(i % 94 + 32)).join(' '))
  const expected = dictionary.subarray(1000, 1800)
  const compressed = zstdCompressSync(expected, { dictionary })
  assert.deepEqual(zstdDecompressSync(compressed, { dictionary }), expected)
  const error = { code: 'ZSTD_error_corruption_detected', errno: 20 }
  assert.throws(() => zstdDecompressSync(compressed), error)
  assert.throws(() => zstdDecompressSync(compressed, { dictionary: Buffer.from('bad') }), error)
  assert.equal(await run(`
    const assert = require('node:assert/strict')
    const { bytes, pull } = require('node:stream/iter')
    const { decompressZstd } = require('node:zlib/iter')
    const data = Buffer.from('${compressed.toString('base64')}', 'base64')
    const error = { code: 'ZSTD_error_corruption_detected', errno: 20 }
    assert.throws(() => require('node:zlib').zstdDecompressSync(data), error)
    await assert.rejects(bytes(pull(data, decompressZstd())), error)
    return 'ok'
  `, true), 'ok')
  assert.deepEqual(run.codecRequests, [])
})
