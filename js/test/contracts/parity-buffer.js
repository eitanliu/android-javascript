const assert = require('node:assert/strict')
const { Buffer, Blob, File, resolveObjectURL, transcode } = require('node:buffer')
assert.ok(Buffer.isBuffer(require('buffer').SlowBuffer.of(1, 2)))
assert.throws(() => new (require('buffer').SlowBuffer)('2'), { code: 'ERR_INVALID_ARG_TYPE' })
const data = Buffer.from('f09f9880', 'hex')
assert.equal(data.toString('base64url'), '8J-YgA')
assert.equal(Buffer.from('8J-YgA', 'base64url').toString(), '😀')
assert.equal(Buffer.stringLength(data), 2)
assert.equal(Buffer.stringLength(data, 'hex'), 8)
assert.equal(Buffer.isEncoding('BASE64URL'), true)
// 估算编码长度和实际解码有不同语义，特别是换行、多余填充和 URL 安全字母表。
for (const [source, estimated, actual] of [
  ['AP8=', 2, '00ff'], ['AP 8=', 3, '00ff'], ['AP8==', 2, '00ff'],
  ['aQ==\n', 3, '69'], ['aGVsbG8=rest', 9, '68656c6c6f'], ['//8_', 3, 'ffff3f'],
  ['AA-', 2, '000f'], ['!', 0, ''], ['=', 0, ''], ['a!aa', 3, '69a6'],
]) {
  for (const encoding of ['base64', 'BASE64URL']) {
    assert.equal(Buffer.byteLength(source, encoding), estimated)
    assert.equal(Buffer.from(source, encoding).toString('hex'), actual)
  }
}
for (const fn of [atob, btoa, require('buffer').atob, require('buffer').btoa]) {
  assert.throws(() => fn(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => fn(Symbol()), TypeError)
}
assert.equal(atob('AP 8=\n'), '\x00\xff')
assert.equal(btoa('\x00\xff'), 'AP8=')
assert.throws(() => atob('Z'), { name: 'InvalidCharacterError', code: 5 })
assert.throws(() => btoa('图片'), { name: 'InvalidCharacterError', code: 5 })
assert.equal(Buffer.of(0, 255).toString('hex'), '00ff')
const words = new Uint16Array([1, 2, 3])
const copied = Buffer.copyBytesFrom(words, 1, 1)
words[1] = 99
assert.equal(copied.readUInt16LE(), 2)
const value = Buffer.alloc(8)
value.writeBigUint64BE(10000000000n)
assert.equal(value.readBigUint64BE(), 10000000000n)
assert.equal(transcode(Buffer.from('你é😀'), 'utf8', 'latin1').toString('hex'), '3fe93f')
const blob = new File([data], 'test.txt', { type: 'TEXT/PLAIN', lastModified: 10 })
assert.ok(blob instanceof Blob)
assert.equal(blob.type, 'text/plain')
assert.equal((await blob.bytes())[0], 240)
assert.equal(await require('stream/consumers').text(blob.textStream()), '😀')
const id = URL.createObjectURL(blob)
assert.equal(await resolveObjectURL(id).text(), '😀')
URL.revokeObjectURL(id)
assert.equal(resolveObjectURL(id), undefined)
const { StringDecoder } = require('string_decoder')
const decoder = new StringDecoder('utf8')
assert.equal(decoder.write(data.subarray(0, 3)), '')
assert.equal(decoder.end(data.subarray(3)), '😀')
'ok'
