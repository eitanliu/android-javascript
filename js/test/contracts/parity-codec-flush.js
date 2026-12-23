const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { once } = require('node:events')
const flush = codec => new Promise((resolve, reject) => codec.flush(error => error ? reject(error) : resolve()))
const first = Buffer.from('one-')
const last = Buffer.from('two')
for (const name of ['Brotli', 'Zstd']) {
  const encoder = zlib['create' + name + 'Compress']()
  const decoder = zlib['create' + name + 'Decompress']()
  const compressed = []
  const restored = []
  encoder.on('data', part => compressed.push(part))
  decoder.on('data', part => restored.push(part))
  encoder.write(first)
  await flush(encoder)
  assert.ok(compressed.length > 0)
  const count = compressed.length
  decoder.write(Buffer.concat(compressed))
  await flush(decoder)
  assert.equal(Buffer.concat(restored).toString(), 'one-')
  const done = once(encoder, 'end')
  encoder.end(last)
  await done
  const decoded = once(decoder, 'end')
  decoder.end(Buffer.concat(compressed.slice(count)))
  await decoded
  assert.equal(Buffer.concat(restored).toString(), 'one-two')
  assert.equal(encoder.bytesWritten, 7)
  const unpack = name === 'Brotli' ? zlib.brotliDecompressSync : zlib.zstdDecompressSync
  assert.equal(unpack(Buffer.concat(compressed)).toString(), 'one-two')
  const test = zlib['create' + name + 'Compress']()
  assert.throws(() => test.flush(-1), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => test.flush('bad'), { code: 'ERR_INVALID_ARG_TYPE' })
  test.destroy()
}
const compress = zlib.createBrotliCompress()
assert.throws(() => compress.params(15, 0, () => {}), { code: 'ERR_OUT_OF_RANGE' })
const pieces = []
compress.on('data', part => pieces.push(part))
compress.write(first)
await new Promise((resolve, reject) => compress.params(5, 0, error => error ? reject(error) : resolve()))
assert.deepStrictEqual(zlib.brotliDecompressSync(Buffer.concat(pieces)), first)
const error = once(compress, 'error')
compress.end(last)
assert.equal((await error)[0].code, 'ERR_BROTLI_COMPRESSION_FAILED')
const decompress = zlib.createBrotliDecompress()
const output = []
decompress.on('data', part => output.push(part))
decompress.write(Buffer.concat(pieces))
await new Promise((resolve, reject) => decompress.params(5, 0, error => error ? reject(error) : resolve()))
assert.deepStrictEqual(Buffer.concat(output), first)
decompress.destroy()
'ok'
