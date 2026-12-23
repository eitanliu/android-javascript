const assert = require('node:assert').strict
const zlib = require('node:zlib')
const bytes = Buffer.from('中文\x00text')
for (const [compress, decompress] of [
  ['gzipSync', 'gunzipSync'],
  ['deflateSync', 'inflateSync'],
  ['deflateRawSync', 'inflateRawSync'],
]) {
  const compressed = zlib[compress](bytes)
  assert.ok(Buffer.isBuffer(compressed))
  assert.deepEqual(zlib[decompress](compressed), bytes)
}
assert.equal(zlib.gunzipSync(zlib.gzipSync('')).length, 0)
const result = await require('util').promisify(zlib.gzip)(bytes)
assert.deepEqual(zlib.unzipSync(result), bytes)
assert.equal(typeof zlib.constants.Z_BEST_SPEED, 'number')
'ok'
