const assert = require('node:assert/strict')
const buffer = require('node:buffer')
const prior = buffer.INSPECT_MAX_BYTES
try {
  buffer.INSPECT_MAX_BYTES = 3
  assert.equal(Buffer.from('abcd').inspect(), '<Buffer 61 62 63 ... 1 more byte>')
  buffer.INSPECT_MAX_BYTES = 2
  assert.equal(require('util').inspect(Buffer.from('abcd')), '<Buffer 61 62 ... 2 more bytes>')
  assert.throws(() => { buffer.INSPECT_MAX_BYTES = -1 }, { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => { buffer.INSPECT_MAX_BYTES = '1' }, { code: 'ERR_INVALID_ARG_TYPE' })
} finally {
  buffer.INSPECT_MAX_BYTES = prior
}
const fs = require('node:fs')
const oldReader = fs.ReadStream
const alias = fs.FileReadStream
class Replacement {
  constructor(file) {
    this.file = file
  }
}
try {
  fs.ReadStream = Replacement
  assert.equal(fs.FileReadStream, alias)
  assert.equal(fs.createReadStream('unused').file, 'unused')
} finally {
  fs.ReadStream = oldReader
}
assert.equal(Object.getOwnPropertyDescriptor(fs, 'F_OK').enumerable, false)
assert.equal(Object.getOwnPropertyDescriptor(fs, 'promises').set, undefined)
assert.equal(Object.getOwnPropertyDescriptor(require('util'), 'transferableAbortSignal').set, undefined)
assert.equal(process.moduleLoadList, process.moduleLoadList)
assert.ok(Object.isFrozen(require('net').BlockList.PRIVATE_RANGES))
const { StringDecoder } = require('node:string_decoder')
const decoder = new StringDecoder('utf8')
assert.equal(decoder.write(Buffer.of(228)), '')
assert.equal(decoder.lastNeed, 2)
assert.equal(decoder.lastTotal, 3)
assert.equal(decoder.lastChar.length, 4)
assert.equal(decoder.write(Uint8Array.of(184, 173)), '中')
assert.equal(decoder.lastNeed, 0)
assert.equal(decoder.lastTotal, 0)
assert.equal(decoder.end(Buffer.of(228)), '�')
assert.equal(decoder.lastNeed, 0)
assert.equal(decoder.write('text'), 'text')
const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
assert.equal(Object.hasOwn(text, 'encoding'), false)
assert.equal(text.ignoreBOM, true)
assert.equal(text.fatal, true)
assert.equal(new TextEncoder().encoding, 'utf-8')
assert.throws(() => text.decode(Buffer.of(255)), TypeError)
'ok'
