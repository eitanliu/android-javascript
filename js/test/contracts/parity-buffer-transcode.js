const assert = require('node:assert/strict')
const { transcode } = require('node:buffer')

// 锁定版 Node 的单字节扩展和转码路径不同。输入限制在视图内部，结果独占缓冲区。
const samples = [
  ['41ff', 'ascii', 'UTF-8', '41efbfbd'],
  ['41ff', 'ASCII', 'ucs-2', '4100ff00'],
  ['41ff', 'ascii', 'latin1', '413f'],
  ['41ff', 'ascii', 'ascii', '413f'],
  ['80ff', 'binary', 'utf8', 'c280c3bf'],
  ['41ff', 'latin1', 'UTF16LE', '4100ff00'],
  ['80ff', 'latin1', 'latin1', '80ff'],
  ['adff', 'latin1', 'ascii', '3f'],
  ['efbbbf41', 'utf8', 'UTF-16LE', 'fffe4100'],
  ['e282', 'utf8', 'utf8', 'efbfbd'],
  ['efbbbf41', 'utf8', 'ascii', '41'],
  ['fffe4100', 'ucs2', 'utf8', 'efbbbf41'],
  ['4100ff', 'utf16le', 'utf8', '41'],
  ['4100ff', 'utf16le', 'latin1', '41'],
  ['4100ff', 'utf16le', 'ascii', '41'],
  ['4100ff', 'utf16le', 'utf16le', '4100fdff'],
  ['c3a9', undefined, 'latin1', 'e9'],
  ['e9', 'latin1', null, 'c3a9'],
  ['e9', 'latin1', '', 'c3a9'],
]
for (const [hex, from, to, expected] of samples) {
  const input = Uint8Array.from(Buffer.from('ff' + hex + 'ff', 'hex'))
  const view = input.subarray(1, -1)
  const converted = transcode(view, from, to)
  assert.ok(Buffer.isBuffer(converted))
  assert.equal(converted.toString('hex'), expected)
  assert.equal(converted.byteOffset, 0)
  assert.equal(converted.buffer.byteLength, converted.length)
  assert.notEqual(converted.buffer, view.buffer)
  assert.equal(Buffer.from(view).toString('hex'), hex)
}

// 单个非 BMP 字符只替换一次。默认可忽略码点只在目标编码无法表示时跳过。
const text = Buffer.from('A\u00ad\u200b☕😀é')
assert.equal(transcode(text, 'utf8', 'ascii').toString(), 'A???')
assert.equal(transcode(text, 'utf8', 'latin1').toString('hex'), '41ad3f3fe9')
assert.equal(transcode(Buffer.alloc(0), 'unknown', 'unknown').length, 0)
assert.throws(() => transcode(new Uint16Array(), 'ascii', 'utf8'), { code: 'ERR_INVALID_ARG_TYPE' })
for (const [hex, from, to] of [
  ['ff', 'utf8', 'utf16le'],
  ['e282', 'utf8', 'ucs2'],
  ['00d8', 'utf16le', 'utf8'],
  ['ff', 'ucs-2', 'utf8'],
]) {
  assert.throws(() => transcode(Buffer.from(hex, 'hex'), from, to), {
    name: 'Error', code: 'U_INVALID_CHAR_FOUND', errno: 10, message: 'Unable to transcode Buffer [U_INVALID_CHAR_FOUND]',
  })
}
for (const invalid of ['hex', 'base64', 'unknown', 42]) {
  assert.throws(() => transcode(Buffer.of(65), invalid, 'utf8'), {
    name: 'Error', code: 'U_ILLEGAL_ARGUMENT_ERROR', errno: 1, message: 'Unable to transcode Buffer [U_ILLEGAL_ARGUMENT_ERROR]',
  })
}
'ok'
