const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { Transform } = require('node:stream')
const parent = Object.getPrototypeOf
const descriptor = Object.getOwnPropertyDescriptor
const namespace = await import('node:zlib')
// 不能由内部绑定推断公开构造器。正常流的继承链及编解码仍使用真实实现。
for (const key of ['Zlib', 'Z_TREES', 'Z_BINARY', 'Z_TEXT', 'Z_UNKNOWN', 'Z_DEFLATED']) {
  assert.equal(key in zlib, false)
  assert.equal(key in zlib.constants, false)
  assert.equal(key in namespace, false)
}
assert.equal(namespace.Gzip, zlib.Gzip)
assert.equal(zlib.constants.Z_FINISH, zlib.Z_FINISH)
assert.equal(zlib.inflateSync(zlib.deflateSync('payload')).toString(), 'payload')
const Zlib = parent(zlib.Gzip)
const ZlibBase = parent(Zlib)
assert.equal(parent(ZlibBase), Transform)
assert.equal(parent(ZlibBase.prototype), Transform.prototype)
assert.equal(parent(parent(zlib.BrotliCompress)), Zlib)
assert.equal(parent(parent(zlib.ZstdCompress)), ZlibBase)

// 各系列共享同一套生命周期方法，派生类型继承真实编解码行为。
for (const name of [
  'Deflate', 'Inflate', 'DeflateRaw', 'InflateRaw', 'Gzip', 'Gunzip', 'Unzip',
  'BrotliCompress', 'BrotliDecompress', 'ZstdCompress', 'ZstdDecompress',
]) {
  const Type = zlib[name]
  const factory = 'create' + name
  assert.equal(Type.name, name)
  assert.equal(Type.length, 1)
  assert.equal(zlib[factory].name, factory)
  assert.equal(descriptor(zlib, factory).writable, false)
  assert.equal(descriptor(zlib, factory).configurable, true)
  assert.equal(parent(Type.prototype), parent(Type).prototype)
  assert.equal(Type.prototype.flush, ZlibBase.prototype.flush)
  assert.equal(Type.prototype.close, ZlibBase.prototype.close)
  assert.equal(Object.hasOwn(Type.prototype, 'reset'), false)
  assert.equal(typeof Type.prototype.params, name.startsWith('Zstd') ? 'undefined' : 'function')
  if (name.startsWith('Zstd')) assert.throws(() => Type(), TypeError)
  else {
    const stream = Type()
    assert.ok(stream instanceof Type)
    stream.close()
  }
  const stream = zlib[factory]({ objectMode: true, writableObjectMode: true, decodeStrings: false })
  assert.ok(stream instanceof Transform)
  assert.ok(stream instanceof Type)
  assert.equal(stream.writableObjectMode, false)
  assert.equal(stream.readableObjectMode, false)
  assert.equal(stream.bytesWritten, 0)
  assert.equal(stream._closed, false)
  assert.throws(() => stream.flush(7), { code: 'ERR_OUT_OF_RANGE' })
  stream.close()
  assert.equal(stream._closed, true)
  assert.throws(() => stream.reset(), { code: 'ERR_INTERNAL_ASSERTION' })
  for (const options of [{ chunkSize: 63 }, { flush: -1 }, { finishFlush: 6 }, { maxOutputLength: 0 }]) {
    assert.throws(() => new Type(options), { code: 'ERR_OUT_OF_RANGE' })
  }
  for (const options of [{ dictionary: 'invalid' }, { chunkSize: null }, { rejectGarbageAfterEnd: 1 }]) {
    assert.throws(() => new Type(options), { code: 'ERR_INVALID_ARG_TYPE' })
  }
}

// 验证基类委派的同步压缩以及构造选项和只读常量。
class Archive extends zlib.Gzip {}
const encoder = new Archive({ level: 1 })
const data = Buffer.from('archive')
const output = encoder._processChunk(data, zlib.constants.Z_FINISH)
assert.equal(encoder.bytesWritten, data.length)
assert.equal(encoder._closed, true)
assert.deepEqual(zlib.gunzipSync(output), data)
assert.equal(parent(zlib.constants), null)
assert.equal(descriptor(zlib, 'Z_FINISH').enumerable, false)
assert.equal(descriptor(zlib.constants, 'Z_FINISH').writable, false)
assert.equal(descriptor(zlib, 'codes').configurable, false)
assert.throws(() => new zlib.Gzip({ windowBits: 8 }), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => new zlib.Deflate({ level: '1' }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new zlib.BrotliCompress({ params: { bad: 1 } }), { code: 'ERR_BROTLI_INVALID_PARAM' })
assert.throws(() => new zlib.ZstdCompress({ params: { bad: 1 } }), { code: 'ERR_ZSTD_INVALID_PARAM' })
assert.throws(() => zlib.crc32(data, -1), { code: 'ERR_OUT_OF_RANGE' })
'ok'
