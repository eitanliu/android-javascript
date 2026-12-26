const assert = require('node:assert/strict')
const v8 = require('node:v8')
assert.equal(require('v8'), v8)
assert.equal((await import('node:v8')).serialize, v8.serialize)

// 原生 Node.js 24.24.0 生成的字节同时作为读、写方向的断言，避免两端同错的自循环测试。
const wire = 'ff0f6f2204746578740063042d4e876522037261775c0a0300ff0922046e756d735c04043412cdab22047265667341026f22016e49547b015e0424000222056b657965643b5e042754490d5a1002000000000000002c033a02220473656c665e007b06'
const shared = { n: 42 }
const value = {
  text: '中文',
  raw: Buffer.from([0, 255, 9]),
  nums: new Uint16Array([0x1234, 0xabcd]),
  refs: [shared, shared],
  keyed: new Map([[shared, new Set([true, -7, 2n])]]),
}
value.self = value
const encoded = v8.serialize(value)
assert.ok(Buffer.isBuffer(encoded))
assert.equal(encoded.toString('hex'), wire)
const copy = v8.deserialize(Buffer.from(wire, 'hex'))
assert.equal(copy.self, copy)
assert.equal(copy.refs[0], copy.refs[1])
assert.equal(copy.refs[0].n, 42)
assert.deepEqual([...copy.keyed.get(copy.refs[0])], [true, -7, 2n])
assert.equal(copy.text, '中文')
assert.ok(Buffer.isBuffer(copy.raw))
assert.equal(copy.raw.toString('hex'), '00ff09')
assert.ok(copy.nums instanceof Uint16Array)
assert.deepEqual([...copy.nums], [0x1234, 0xabcd])

// 基础 Serializer 保留共享底层存储关系，默认序列化器只写入视图可见区间。
const backing = Uint8Array.from([4, 7, 9, 1]).buffer
const first = new v8.Serializer()
first.writeHeader()
assert.equal(first.writeValue([new Uint16Array(backing, 2), new DataView(backing, 0, 2), backing]), true)
const raw = 'ff0f410342040407090156570202005e01563f0002005e01240003'
assert.equal(first.releaseBuffer().toString('hex'), raw)
const reader = new v8.Deserializer(Buffer.from(raw, 'hex'))
assert.equal(reader.getWireFormatVersion(), 0)
assert.equal(reader.readHeader(), true)
assert.equal(reader.getWireFormatVersion(), 15)
const views = reader.readValue()
assert.equal(views[0].buffer, views[2])
assert.equal(views[1].buffer, views[2])
assert.equal(views[0].byteOffset, 2)
assert.equal(views[1].getUint8(1), 7)
assert.equal(v8.serialize(Buffer.from([1, 2, 3]).subarray(1)).toString('hex'), 'ff0f5c0a020203')

const numbers = new v8.Serializer()
numbers.writeHeader()
numbers.writeUint32(300)
numbers.writeUint64(0xffffffff, 0x76543210)
numbers.writeDouble(-1.25)
numbers.writeRawBytes(new Uint8Array([4, 5]))
const numberWire = 'ff0fac0290e4d0b2f7ffffffff01000000000000f4bf0405'
assert.equal(numbers.releaseBuffer().toString('hex'), numberWire)
const numeric = new v8.Deserializer(Buffer.from(numberWire, 'hex'))
numeric.readHeader()
assert.equal(numeric.readUint32(), 300)
assert.deepEqual(numeric.readUint64(), [0xffffffff, 0x76543210])
assert.equal(numeric.readDouble(), -1.25)
assert.equal(numeric.readRawBytes(2).toString('hex'), '0405')
assert.throws(() => numeric.readUint32(), /ReadUint32/)

const transfers = new v8.DefaultSerializer()
transfers.writeHeader()
transfers.transferArrayBuffer(13, backing)
transfers.writeValue(backing)
const token = transfers.releaseBuffer()
assert.equal(token.toString('hex'), 'ff0f740d')
const target = new v8.DefaultDeserializer(token)
target.readHeader()
target.transferArrayBuffer(13, backing)
assert.equal(target.readValue(), backing)

// 数字转换失败不能移动偏移；重入时先写入转换函数交付的字节。
const ordered = new v8.Serializer()
ordered.writeHeader()
for (const invalid of [1n, Symbol()]) assert.throws(() => ordered.writeDouble(invalid), TypeError)
const problem = new Error('numeric coercion')
assert.throws(() => ordered.writeDouble({ valueOf() { throw problem } }), error => error === problem)
ordered.writeDouble({
  valueOf() {
    ordered.writeUint32(42)
    return 1.25
  },
})
assert.equal(ordered.releaseBuffer().toString('hex'), 'ff0f2a000000000000f43f')

// 发送端只登记普通 ArrayBuffer，接收端可以选择本会话的共享缓冲区，保留各视图的范围和身份。
const transferWriter = new v8.Serializer()
const sharedTarget = new SharedArrayBuffer(8)
assert.throws(() => transferWriter.transferArrayBuffer(1, sharedTarget), { code: 'ERR_INVALID_ARG_TYPE' })
transferWriter.writeHeader()
transferWriter.transferArrayBuffer(33, backing)
transferWriter.writeValue([backing, new Uint8Array(backing, 1, 2), new DataView(backing, 2, 2)])
const transferReader = new v8.Deserializer(transferWriter.releaseBuffer())
for (const api of [transferWriter, transferReader]) {
  assert.throws(() => api.transferArrayBuffer({ valueOf() { throw problem } }, null), error => error === problem)
}
assert.throws(() => transferReader.transferArrayBuffer(33, null), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'arrayBuffer must be an ArrayBuffer or SharedArrayBuffer',
})
transferReader.readHeader()
transferReader.transferArrayBuffer(33, sharedTarget)
const [storage, bytes, view] = transferReader.readValue()
assert.equal(storage, sharedTarget)
assert.equal(bytes.buffer, sharedTarget)
assert.equal(view.buffer, sharedTarget)
assert.equal(bytes.byteOffset, 1)
assert.equal(view.byteOffset, 2)
bytes[1] = 87
assert.equal(view.getUint8(0), 87)

const values = [undefined, null, true, false, -0, NaN, Infinity, -2147483648, 4294967295, 1.25,
  -123456789012345678901234n, 'látin', '中文🙂', '\ud800', '汉'.repeat(100)]
for (const item of values) assert.ok(Object.is(v8.deserialize(v8.serialize(item)), item))
const sparse = v8.deserialize(v8.serialize([, undefined, , 7]))
assert.equal(sparse.length, 4)
assert.equal(0 in sparse, false)
assert.equal(1 in sparse, true)
const deep = v8.deserialize(v8.serialize({ ['__proto__']: 7, when: new Date(123), pattern: /a+b/gi }))
assert.equal(Object.getPrototypeOf(deep), Object.prototype)
assert.equal(deep.__proto__, 7)
assert.equal(deep.when.getTime(), 123)
assert.equal(String(deep.pattern), '/a+b/gi')
const failure = new TypeError('invalid')
failure.stack = 'fixed'
failure.cause = failure
const reason = v8.deserialize(v8.serialize(failure))
assert.ok(reason instanceof TypeError)
assert.equal(reason.message, 'invalid')
assert.equal(reason.stack, 'fixed')
assert.equal(reason.cause, reason)
assert.throws(() => v8.serialize(Symbol('no')), /could not be cloned/)
assert.throws(() => v8.serialize(() => undefined), /could not be cloned/)
assert.throws(() => v8.serialize(Promise.resolve(42)), /could not be cloned/)
assert.throws(() => v8.serialize(new WeakMap()), /could not be cloned/)
assert.throws(() => v8.deserialize('bad'), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => v8.deserialize(Buffer.from([255, 15, 94, 1])), /Unable to deserialize/)
assert.throws(() => v8.deserialize(Buffer.alloc(0)), /unsupported version/)
'ok'
