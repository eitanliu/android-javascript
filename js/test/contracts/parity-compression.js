const assert = require('node:assert/strict')
const z = require('node:zlib')
const { promisify } = require('node:util')
const { Readable } = require('node:stream')
const { buffer } = require('node:stream/consumers')
assert.equal(z.crc32('abcdef'), 1267612143)
assert.equal(z.crc32('def', z.crc32('abc')), z.crc32('abcdef'))
const data = Buffer.from('中文 mixed data'.repeat(12000))
const sample = Uint8Array.of(9, 1, 2, 3, 4, 8)
for (const [encode, decode] of [
  ['gzip', 'gunzip'], ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'unzip'],
  ['brotliCompress', 'brotliDecompress'], ['zstdCompress', 'zstdDecompress'],
]) {
  const sync = z[encode + 'Sync']
  const unpack = z[decode + 'Sync']
  const compress = promisify(z[encode])
  const decompress = promisify(z[decode])
  for (const view of [sample, sample.buffer, new Uint16Array(sample.buffer, 2, 2), new DataView(sample.buffer, 1, 4)]) {
    const expected = ArrayBuffer.isView(view) ? Buffer.from(view.buffer, view.byteOffset, view.byteLength) : Buffer.from(view)
    assert.deepEqual(unpack(Uint8Array.from(sync(view))), expected)
    const compressed = Uint8Array.from(await compress(view))
    assert.deepEqual(await decompress(new DataView(compressed.buffer)), expected)
  }
  assert.throws(() => sync(123), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => z[encode](sample), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.equal(unpack(await compress(null)).length, 0)
  const frame = sync('hello')
  const joined = Buffer.concat([frame, frame])
  const multi = ['gunzip', 'unzip', 'zstdDecompress'].includes(decode)
  const Type = z[decode[0].toUpperCase() + decode.slice(1)]
  for (const result of [unpack(joined, { info: true }), await decompress(joined, { info: true })]) {
    assert.ok(result.engine instanceof Type)
    assert.equal(result.engine.bytesWritten, multi ? joined.length : frame.length)
    assert.equal(result.buffer.toString(), multi ? 'hellohello' : 'hello')
  }
  const strict = { rejectGarbageAfterEnd: true }
  if (decode === 'zstdDecompress') {
    assert.equal(unpack(joined, strict).toString(), 'hellohello')
    assert.equal((await decompress(joined, strict)).toString(), 'hellohello')
  } else {
    const error = { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' }
    assert.throws(() => unpack(joined, strict), error)
    await assert.rejects(decompress(joined, strict), error)
  }
  assert.throws(() => unpack(frame, { rejectGarbageAfterEnd: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => unpack(frame, { maxOutputLength: 3 }), { code: 'ERR_BUFFER_TOO_LARGE' })
  await assert.rejects(decompress(frame, { maxOutputLength: 3 }), { code: 'ERR_BUFFER_TOO_LARGE' })
}
for (const [compress, decompress] of [
  ['Gzip', 'Gunzip'], ['Deflate', 'Inflate'], ['DeflateRaw', 'InflateRaw'], ['Gzip', 'Unzip'],
]) {
  const encoder = z['create' + compress]()
  const decoder = z['create' + decompress]()
  assert.ok(encoder instanceof require('stream').Transform)
  const result = buffer(decoder)
  const complete = require('stream/promises').pipeline(Readable.from([data.slice(0, 5), data.slice(5)]), encoder, decoder)
  assert.deepEqual(await result, data)
  await complete
  assert.equal(encoder.bytesWritten, data.length)
}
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
