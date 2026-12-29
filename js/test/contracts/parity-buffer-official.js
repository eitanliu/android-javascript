const assert = require('node:assert/strict')
const { Buffer, isAscii, isUtf8 } = require('node:buffer')
const { StringDecoder } = require('node:string_decoder')

// 更换原型不改变缓冲区的内部槽；同名标签不能冒充缓冲区。
const storage = Uint8Array.of(3, 4, 5).buffer
const foreign = Object.create(null, Object.getOwnPropertyDescriptors(ArrayBuffer.prototype))
Object.setPrototypeOf(storage, foreign)
const slice = Buffer.from(storage, 1, 2)
slice[0] = 7
assert.equal(new Uint8Array(storage)[1], 7)
assert.equal(Buffer.byteLength(storage), 3)
assert.throws(() => Buffer.from({ [Symbol.toStringTag]: 'ArrayBuffer', byteLength: 3 }), { code: 'ERR_INVALID_ARG_TYPE' })
const otherBytes = Uint8Array.of(97, 98)
Object.setPrototypeOf(otherBytes, Object.create(Object.getPrototypeOf(Uint8Array.prototype)))
Object.defineProperty(otherBytes, Symbol.toStringTag, { value: 'DataView' })
assert.equal(Buffer.compare(otherBytes, Buffer.from('ab')), 0)
assert.equal(Buffer.concat([otherBytes]).toString(), 'ab')
assert.equal(Buffer.from('xab').indexOf(otherBytes), 1)
const otherView = Object.setPrototypeOf(new DataView(new ArrayBuffer(2)), null)
for (const fn of [isAscii, isUtf8, Buffer.stringLength, Buffer.copyBytesFrom]) {
  assert.throws(() => fn(otherView), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 逐个验证不同宽度、端序和偏移。无符号值覆盖四字节以上的范围，越界不会修改数据。
for (const order of ['BE', 'LE']) {
  for (let width = 1; width <= 6; width++) {
    const out = Buffer.alloc(9, 0xaa)
    const limit = 2 ** (width * 8)
    assert.equal(out['writeUInt' + order](limit - 1, 1, width), 1 + width)
    assert.equal(out['readUInt' + order](1, width), limit - 1)
    assert.equal(out['writeInt' + order](-limit / 2, 1, width), 1 + width)
    assert.equal(out['readInt' + order](1, width), -limit / 2)
    const original = Buffer.from(out)
    assert.throws(() => out['writeUInt' + order](limit, 1, width), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => out['writeInt' + order](1, -1, width), { code: 'ERR_OUT_OF_RANGE' })
    assert.throws(() => out['readUInt' + order](undefined, width), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.deepEqual(out, original)
  }
}
assert.throws(() => Buffer.alloc(3).readFloatLE(), { code: 'ERR_BUFFER_OUT_OF_BOUNDS' })
assert.throws(() => Buffer.alloc(3).readUInt8('0'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => Buffer.allocUnsafe(NaN), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => Buffer.copyBytesFrom(new DataView(new ArrayBuffer(1))), { code: 'ERR_INVALID_ARG_TYPE' })
const numbers = new Uint8Array(10)
Buffer.prototype.writeDoubleBE.call(numbers, -0, 2)
assert.ok(Object.is(Buffer.prototype.readDoubleBE.call(numbers, 2), -0))
assert.equal(Buffer.prototype.readUint16BE, Buffer.prototype.readUInt16BE)
assert.equal(Buffer.isBuffer(Buffer.prototype.subarray.call(numbers, 1)), true)
assert.equal(Buffer.isBuffer(Buffer.prototype.slice.call(numbers, 1)), false)

// 搜索末尾是绝对字节位置。非字节视图的复制按原始字节和实际视图偏移处理。
const sample = Buffer.from('ababa')
assert.equal(sample.indexOf('aba', 1, 4), -1)
assert.equal(sample.lastIndexOf('aba', 4, 4), 0)
assert.equal(sample.indexOf('', 9, 4), 4)
assert.equal(sample.includes(Uint8Array.of(98), 1, 2), true)
assert.equal(sample.compare(sample, 1, 2, 0, 1), -1)
assert.throws(() => sample.compare(sample, '0'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(sample.equals(Uint8Array.from(sample)), true)
const destination = new Uint16Array(4)
assert.equal(sample.copy(destination.subarray(1), 1, 0, 4), 4)
assert.deepEqual([...new Uint8Array(destination.buffer)], [0, 0, 0, 97, 98, 97, 98, 0])
const bytes = Uint8Array.of(1, 2)
Object.defineProperty(bytes, 'length', { value: 100 })
assert.deepEqual([...Buffer.concat([bytes, Buffer.of(3)], 5)], [1, 2, 3, 0, 0])
assert.throws(() => Buffer.concat([Buffer.of(1), null]), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(Buffer.alloc(3).write('😀', 0, 3), 0)
assert.equal(Buffer.alloc(3).write('abc', 0, 3, 'ucs2'), 2)
assert.equal(Buffer.from('ababa', 'ucs2').indexOf('a', 1, 'ucs2'), 4)
assert.equal(Buffer.from('abc', 'ucs2').indexOf('', 8, 5, 'ucs2'), 4)
assert.equal(Buffer.from('abc', 'ucs2').subarray(0, 5).lastIndexOf('b', -3, 'ucs2'), -1)
assert.equal(Buffer.byteLength('\ud83d\ud83d'), 6)
assert.equal(Buffer.from('\ud83d\ud83d').toString(), '��')
assert.equal(Buffer.from([0xe2, 0x82, 0x41]).toString(), '�A')
assert.equal(Buffer.stringLength(Buffer.from([0xe2, 0x82, 0x41])), 2)
for (const fn of [isAscii, isUtf8, Buffer.stringLength]) {
  assert.throws(() => fn(new DataView(new ArrayBuffer(2))), { code: 'ERR_INVALID_ARG_TYPE' })
}
const detached = Uint8Array.of(0xff)
structuredClone(detached.buffer, { transfer: [detached.buffer] })
assert.ok(isAscii(detached))
assert.ok(isUtf8(detached.buffer))
assert.equal(Buffer.stringLength(detached), 0)
const shared = new SharedArrayBuffer(3)
new Uint8Array(shared).set([0xe4, 0xb8, 0xad])
assert.equal(Buffer.byteLength(shared), 3)
assert.equal(Buffer.stringLength(shared), 1)

// 分块不应改变最终文本。最后一个字节不足以组成完整 UTF-16 单元，结束时应丢弃。
const chunks = Buffer.from([0xef, 0xbb, 0xbf, 0xf0, 0x9f, 0x98, 0x80, 0xe2, 0x82, 65, 0xf6, 0x9b, 0xd1])
for (const encoding of ['utf8', 'utf16le', 'ascii', 'binary', 'hex', 'base64', 'base64url']) {
  for (let i = 0; i <= chunks.length; i++) {
    const decoder = new StringDecoder(encoding)
    const part = decoder.write(new DataView(chunks.buffer, chunks.byteOffset, i))
    assert.equal(part + decoder.end(chunks.subarray(i)), chunks.toString(encoding))
    assert.equal(decoder.lastNeed, 0)
    assert.equal(decoder.lastTotal, 0)
    assert.equal(decoder.end(chunks), chunks.toString(encoding))
  }
}
const receiver = {}
StringDecoder.call(receiver, 'ucs-2')
assert.equal(receiver.encoding, 'utf16le')
const decoder = new StringDecoder('utf8')
const previous = decoder.lastChar
assert.equal(decoder.write(Uint8Array.of(0xe2, 0x82)), '')
assert.equal(previous[1], 0x82)
assert.equal(decoder.lastNeed, 1)
assert.equal(decoder.lastTotal, 3)
assert.equal(decoder.end(Uint8Array.of(0xac)), '€')
assert.equal(decoder.text('abc', 1), 'bc')
assert.throws(() => decoder.end(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new StringDecoder('unknown'), { code: 'ERR_UNKNOWN_ENCODING' })
assert.throws(() => StringDecoder.prototype.write(Buffer.alloc(1)), { code: 'ERR_INVALID_THIS' })
'ok'
