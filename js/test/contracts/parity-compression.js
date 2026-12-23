const assert = require('node:assert/strict')
const z = require('node:zlib')
const { promisify } = require('node:util')
const { Readable } = require('node:stream')
const { buffer } = require('node:stream/consumers')
assert.equal(z.crc32('abcdef'), 1267612143)
assert.equal(z.crc32('def', z.crc32('abc')), z.crc32('abcdef'))
const data = Buffer.from('中文 mixed data'.repeat(12000))
for (const [prefix, input] of [
  ['brotli', 'iwaATm9kZS5qcyDkvaDlpb0D'],
  ['zstd', 'KLUv/SAOcQAATm9kZS5qcyDkvaDlpb0='],
]) {
  const name = prefix === 'brotli' ? 'Brotli' : 'Zstd'
  const compressed = z[prefix + 'CompressSync'](data)
  const decompress = z[prefix + 'DecompressSync']
  assert.equal(decompress(Buffer.from(input, 'base64')).toString(), 'Node.js 你好')
  assert.deepEqual(decompress(compressed), data)
  assert.throws(() => decompress(compressed, { maxOutputLength: 12 }))
  const result = await promisify(z[prefix + 'Decompress'])(await promisify(z[prefix + 'Compress'])(data))
  assert.deepEqual(result, data)
  const output = Readable.from([data.subarray(0, 8), data.subarray(8)])
    .pipe(z['create' + name + 'Compress']())
    .pipe(z['create' + name + 'Decompress']())
  assert.deepEqual(await buffer(output), data)
}
'ok'
