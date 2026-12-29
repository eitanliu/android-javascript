const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { buffer } = require('node:stream/consumers')

// 组合操作要能消费压缩器和解压器实际发出的字节，并在所有分块交付后结束。
const payload = Buffer.from('前缀-' + 'abc'.repeat(256) + '-后缀')
async function collect(codec, input) {
  const seen = []
  const result = codec.compose(async function* (chunks) {
    for await (const chunk of chunks) {
      seen.push(chunk.length)
      yield chunk
    }
  })
  codec.write(input.subarray(0, 1))
  codec.end(input.subarray(1))
  const output = await buffer(result)
  assert.ok(seen.length > 0)
  assert.equal(seen.reduce((total, size) => total + size, 0), output.length)
  return output
}

const encoded = await collect(new zlib.Deflate(), payload)
assert.deepEqual(zlib.inflateSync(encoded), payload)
assert.deepEqual(await collect(new zlib.Inflate(), encoded), payload)
const raw = await collect(new zlib.DeflateRaw(), payload)
assert.deepEqual(zlib.inflateRawSync(raw), payload)
assert.deepEqual(await collect(new zlib.InflateRaw(), raw), payload)
const gzip = await collect(new zlib.Gzip(), payload)
assert.deepEqual(zlib.gunzipSync(gzip), payload)
assert.deepEqual(await collect(new zlib.Gunzip(), gzip), payload)
assert.deepEqual(await collect(new zlib.Unzip(), gzip), payload)
const brotli = await collect(new zlib.BrotliCompress(), payload)
assert.deepEqual(zlib.brotliDecompressSync(brotli), payload)
assert.deepEqual(await collect(new zlib.BrotliDecompress(), brotli), payload)
const zstd = await collect(new zlib.ZstdCompress(), payload)
assert.deepEqual(zlib.zstdDecompressSync(zstd), payload)
assert.deepEqual(await collect(new zlib.ZstdDecompress(), zstd), payload)
'ok'
