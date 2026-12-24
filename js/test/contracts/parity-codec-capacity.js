const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const data = Buffer.alloc(8 * 1024 * 1024 + 37, 42)
data[data.length - 1] = 7
for (const [compress, decompress] of [
  [zlib.brotliCompressSync, zlib.brotliDecompressSync],
  [zlib.zstdCompressSync, zlib.zstdDecompressSync],
]) {
  const packed = compress(data)
  const decoded = decompress(packed, { maxOutputLength: data.length })
  assert.ok(decoded.equals(data))
  assert.throws(() => decompress(packed, { maxOutputLength: 64 }), { code: 'ERR_BUFFER_TOO_LARGE' })
  assert.throws(() => decompress(packed, { maxOutputLength: 0 }), { code: 'ERR_OUT_OF_RANGE' })
}
'ok'
