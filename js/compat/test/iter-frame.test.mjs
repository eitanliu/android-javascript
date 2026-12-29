import assert from 'node:assert/strict'
import test from 'node:test'
import { iterCases } from '../iter-cases.mjs'
import { frameSeeds, iterFrameCases } from '../iter-frame-cases.mjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { streamIteratorFlag } from '../protocol.mjs'

function generate(require) {
  const { bytesSync, pullSync } = require('node:stream/iter')
  const zlib = require('node:zlib/iter')
  const first = Buffer.from('alphabet-中文'.repeat(3))
  const second = Buffer.from('xyz:321'.repeat(2))
  const dictionary = Buffer.from(Array.from({ length: 1000 }, (_, i) =>
    i.toString(36) + '-' + String.fromCharCode(i % 94 + 32)).join(' '))
  const frames = {}
  for (const format of ['Gzip', 'Deflate', 'Zstd', 'Brotli']) {
    function compress(input, options) {
      const transform = zlib['compress' + format + 'Sync'](options)
      return Buffer.from(bytesSync(pullSync(input, transform))).toString('base64')
    }
    frames[format] = [
      compress(first), compress(second), compress(dictionary.subarray(1000, 1800), { dictionary }),
    ]
  }
  return frames
}

// 只有此测试的原生子进程需要实验开关。控制器导入清单时不生成压缩帧。
test('iterFrameSeedsMatchLockedReference', async () => {
  const adapter = new NodeReferenceAdapter()
  await adapter.initialize()
  const result = await adapter.execute({
    id: 'fixture/iter-frames', filename: 'frames.cjs', flags: [streamIteratorFlag],
    source: 'return (' + generate + ')(require)',
  })
  assert.equal(result.status, 'pass', result.error?.message)
  assert.deepEqual(JSON.parse(result.value), frameSeeds)
})

// 四份脚本逐行交回字节和失败信息。固定原生输入规模，不能把异常统一替换为成功或漏掉拆分点。
test('iterFrameCasesKeepEveryPartition', async () => {
  const adapter = new NodeReferenceAdapter()
  await adapter.initialize()
  const tests = iterFrameCases()
  const plan = iterCases()
  const counts = { Gzip: 159, Deflate: 123, Zstd: 251, Brotli: 107 }
  assert.equal(tests.length, 4)
  for (const entry of tests) {
    assert.equal(plan.filter(item => item.id === entry.id).length, 1)
    const result = await adapter.execute(entry)
    assert.equal(result.status, 'pass', result.error?.message)
    const rows = JSON.parse(result.value)
    const { format } = rows[0]
    assert.equal(entry.id, 'behavior/iter-frames-' + format.toLowerCase())
    assert.equal(rows.length, counts[format])
    const keys = rows.map(item => [item.name, item.mode, item.partition, item.sync].join('/'))
    assert.equal(new Set(keys).size, rows.length)
    for (const row of rows) {
      assert.equal(row.format, format)
      if (row.error !== undefined) {
        assert.equal(typeof row.error, 'string')
        assert.equal(row.value, undefined)
      } else {
        const output = Buffer.from(row.value, 'base64')
        assert.equal(row.len, output.length)
        if (row.name === 'one') assert.equal(output.toString(), 'alphabet-中文'.repeat(3))
      }
    }
    for (const sync of [true, false]) {
      const dictionary = rows.filter(row => row.name === 'dict' && row.sync === sync)
      assert.deepEqual(dictionary.map(row => row.mode), ['yes', 'yes', 'no', 'no', 'wrong', 'wrong'])
      assert.equal(dictionary[0].len, 800)
      assert.equal(dictionary[1].value, dictionary[0].value)
      assert.ok(rows.some(row => row.sync === sync && row.name === 'missing' && row.error === 'Z_BUF_ERROR'))
    }
  }
})
