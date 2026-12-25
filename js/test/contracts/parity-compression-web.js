const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const web = require('node:stream/web')
const { buffer } = require('node:stream/consumers')
for (const name of ['CompressionStream', 'DecompressionStream']) {
  const Type = web[name]
  assert.equal(Type, globalThis[name])
  assert.equal(Type.name, name)
  assert.deepEqual(Object.keys(Type.prototype), ['readable', 'writable'])
  for (const format of [undefined, 'GZIP', 'br', 'zstd', 'toString']) {
    assert.throws(() => new Type(format), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  const stream = new Type('deflate')
  assert.equal(Object.prototype.toString.call(stream), '[object ' + name + ']')
  assert.ok(stream.readable instanceof ReadableStream)
  assert.ok(stream.writable instanceof WritableStream)
  await stream.readable.cancel()
}

// 原生 Node 产生的字节跨块送入解码器。反方向交给 zlib 校验原文，压缩器无需生成完全相同的编码。
const text = 'Node.js 你好'
const data = Buffer.from(text.repeat(6000))
for (const [format, decode, vector] of [
  ['gzip', 'gunzipSync', 'H4sIAAAAAAAAE/PLT0nVyypWeLJ3wdOlewGENxbsDgAAAA=='],
  ['deflate', 'inflateSync', 'eJzzy09J1csqVniyd8HTpXsBLTkHOg=='],
  ['deflate-raw', 'inflateRawSync', '88tPSdXLKlZ4snfB06V7AQ=='],
  ['brotli', 'brotliDecompressSync', 'iwaATm9kZS5qcyDkvaDlpb0D'],
]) {
  const input = Buffer.from(vector, 'base64')
  const decodeChunks = chunks => buffer(ReadableStream.from(chunks).pipeThrough(new DecompressionStream(format)))
  assert.equal((await decodeChunks([input.subarray(0, 1), input.subarray(1)])).toString(), text)
  const first = new DataView(data.buffer, data.byteOffset, 9)
  const chunks = [first, data.subarray(9, 12), Uint8Array.from(data.subarray(12)).buffer]
  const compressed = await buffer(ReadableStream.from(chunks).pipeThrough(new CompressionStream(format)))
  assert.deepEqual(zlib[decode](compressed), data)
  assert.deepEqual(await decodeChunks([compressed]), data)
  for (const incomplete of [Buffer.alloc(0), input.subarray(0, -1)]) {
    await assert.rejects(decodeChunks([incomplete]), { name: 'TypeError', code: 'Z_BUF_ERROR' })
  }
  for (const extra of [[input, Buffer.of(1)], [Buffer.concat([input, input])]]) {
    await assert.rejects(decodeChunks(extra), { name: 'TypeError', code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' })
  }
}
const bad = new Blob(['invalid gzip']).stream().pipeThrough(new DecompressionStream('gzip'))
await assert.rejects(buffer(bad), { name: 'TypeError', code: 'Z_DATA_ERROR' })
'ok'
