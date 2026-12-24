const assert = require('node:assert/strict')
const constants = process.binding('constants')
assert.equal(constants, process.binding('constants'))
assert.equal(Object.getPrototypeOf(constants), null)
assert.equal(constants.fs.O_RDONLY, require('constants').O_RDONLY)
assert.equal(constants.os.signals.SIGTERM, require('os').constants.signals.SIGTERM)
assert.equal(constants.crypto.RSA_PKCS1_OAEP_PADDING, require('crypto').constants.RSA_PKCS1_OAEP_PADDING)
assert.equal(constants.zlib.Z_SYNC_FLUSH, require('zlib').constants.Z_SYNC_FLUSH)
assert.ok(Object.isFrozen(require('node:constants')))
assert.ok(Object.isFrozen(constants.os.signals))
for (const name of ['fs', 'os', 'crypto', 'zlib', 'buffer']) {
  const api = require('node:' + name)
  const field = Object.getOwnPropertyDescriptor(api, 'constants')
  assert.deepStrictEqual([field.enumerable, field.writable, field.configurable], [true, false, false])
  if (name !== 'buffer') assert.equal(api.constants, constants[name])
}
assert.equal(require('fs/promises').constants, constants.fs)
assert.equal(Object.keys(constants.os.errno).some(name => name.startsWith('ENGINE_')), false)
assert.equal(constants.trace.TRACE_EVENT_PHASE_BEGIN, 'B'.charCodeAt(0))
assert.equal(constants.trace.TRACE_EVENT_PHASE_END, 'E'.charCodeAt(0))
assert.equal(constants.internal.EXTENSIONLESS_FORMAT_JAVASCRIPT, 0)
assert.equal(constants.internal.EXTENSIONLESS_FORMAT_WASM, 1)
for (const group of [constants.fs, constants.crypto, constants.zlib, constants.trace, constants.internal,
  constants.os.errno, constants.os.dlopen, constants.os.priority, constants.os.signals]) {
  assert.equal(Object.getPrototypeOf(group), null)
  for (const key of Object.keys(group)) {
    if (key === 'defaultCipherList') continue
    const field = Object.getOwnPropertyDescriptor(group, key)
    assert.equal(field.writable, false, key)
    assert.equal(field.configurable, false, key)
  }
}
const types = process.binding('util')
assert.notEqual(types, process.binding('util'))
assert.equal(types.isMap, require('util').types.isMap)
assert.equal(types.isMap(new Map()), true)
assert.equal(types.isUint8Array(Buffer.alloc(1)), true)
const uv = process.binding('uv')
assert.equal(uv.errname(uv.UV_ENOENT), 'ENOENT')
assert.equal(uv.getErrorMap().get(uv.UV_ENOENT)[0], 'ENOENT')
const binary = process.binding('buffer')
assert.equal(binary.byteLengthUtf8('中文'), 6)
assert.equal(binary.isUtf8(Buffer.from('中文')), true)
assert.equal(binary.isAscii(Buffer.of(255)), false)
assert.equal(binary.kMaxLength, require('buffer').kMaxLength)
assert.throws(() => process.binding('no-such-binding'), /No such module/)
'ok'
