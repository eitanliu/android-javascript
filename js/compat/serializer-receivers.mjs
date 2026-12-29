// 自建视图经自定义编解码回调往返。回调内再次读写对象，要求外层引用与嵌套对象各自保持身份。
function views(require) {
  const assert = require('node:assert/strict')
  const { Serializer, Deserializer } = require('node:v8')
  const payload = Uint8Array.of(20, 1, 2, 3, 4, 5, 6, 7, 8)
  const first = payload.subarray(1, 4)
  const second = new DataView(payload.buffer, 4, 4)
  const description = { n: 17 }
  const written = []
  const read = []
  class Writer extends Serializer {
    _writeHostObject(value) {
      assert.equal(this, writer)
      written.push(value)
      assert.equal(this.writeValue(description), true)
      this.writeUint32(value.byteLength)
      this.writeRawBytes(value)
    }
  }
  class Reader extends Deserializer {
    _readHostObject() {
      assert.equal(this, reader)
      const data = this.readValue()
      const bytes = this.readRawBytes(this.readUint32())
      const result = { data, bytes: [...bytes] }
      read.push(result)
      return result
    }
  }
  const writer = new Writer()
  writer.writeHeader()
  assert.equal(writer._setTreatArrayBufferViewsAsHostObjects(true), undefined)
  assert.equal(writer.writeValue([first, description, first, second]), true)
  writer._setTreatArrayBufferViewsAsHostObjects(false)
  assert.equal(writer.writeValue(Uint8Array.of(7, 8)), true)
  assert.equal(written.length, 2)
  assert.equal(written[0], first)
  assert.equal(written[1], second)
  const packet = writer.releaseBuffer()
  const reader = new Reader(packet)
  assert.equal(reader.readHeader(), true)
  const copy = reader.readValue()
  assert.equal(read.length, 2)
  assert.equal(copy[0], read[0])
  assert.equal(copy[0], copy[2])
  assert.equal(copy[3], read[1])
  assert.equal(copy[0].data, copy[1])
  assert.equal(copy[3].data, copy[1])
  assert.deepEqual(copy[1], description)
  assert.deepEqual(copy[0].bytes, [1, 2, 3])
  assert.deepEqual(copy[3].bytes, [4, 5, 6, 7])
  assert.deepEqual(reader.readValue(), Uint8Array.of(7, 8))
  assert.equal(read.length, 2)
  const unsupported = new Deserializer(packet)
  unsupported.readHeader()
  assert.throws(() => unsupported.readValue(), { name: 'Error', message: 'Unable to deserialize cloned data.' })
  const marker = new Error('view not supported')
  const refusing = new Serializer()
  refusing._setTreatArrayBufferViewsAsHostObjects(true)
  refusing._writeHostObject = () => { throw marker }
  assert.throws(() => refusing.writeValue(first), error => error === marker)
  const rejecting = new Deserializer(packet)
  rejecting.readHeader()
  rejecting._readHostObject = () => { throw marker }
  assert.throws(() => rejecting.readValue(), error => error === marker)
  return packet.toString('hex')
}

// 不可克隆的符号走覆写方法，错误对象由回调创建并原样抛给调用方。
function cloneError(require) {
  const assert = require('node:assert/strict')
  const { Serializer } = require('node:v8')
  const marker = new TypeError('custom clone error')
  const calls = []
  class Writer extends Serializer {
    _getDataCloneError(message) {
      assert.equal(this, writer)
      calls.push(message)
      return marker
    }
  }
  const writer = new Writer()
  assert.throws(() => writer.writeValue(Symbol('sample')), error => error === marker)
  assert.deepEqual(calls, ['Symbol(sample) could not be cloned.'])
  const ordinary = new Serializer()
  assert.throws(() => ordinary.writeValue(Symbol('sample')), {
    name: 'Error', message: 'Symbol(sample) could not be cloned.',
  })
  return 'ok'
}

// 共享引用只写调用方分配的编号。锁定版本中，登记相同共享缓冲区也不能读取这种引用。
function shared(require) {
  const assert = require('node:assert/strict')
  const { Serializer, Deserializer } = require('node:v8')
  const storage = new SharedArrayBuffer(8)
  const view = new Uint8Array(storage, 1, 4)
  view.set([1, 2, 3, 4])
  const received = []
  class Writer extends Serializer {
    _getSharedArrayBufferId(buffer) {
      assert.equal(this, writer)
      received.push(buffer)
      return 300
    }
  }
  const writer = new Writer()
  writer.writeHeader()
  assert.equal(writer.writeValue([storage, view, storage]), true)
  assert.equal(received.length, 1)
  assert.equal(received[0], storage)
  const packet = writer.releaseBuffer()
  assert.equal(packet.toString('hex'), 'ff0f410375ac025e0156420104005e01240003')
  const reader = new Deserializer(packet)
  assert.equal(reader.readHeader(), true)
  assert.equal(reader.transferArrayBuffer(300, storage), undefined)
  assert.throws(() => reader.readValue(), { name: 'Error', message: 'Unable to deserialize cloned data.' })
  assert.deepEqual([...view], [1, 2, 3, 4])

  const missing = new Serializer()
  assert.throws(() => missing.writeValue(storage), { name: 'Error', message: '#<SharedArrayBuffer> could not be cloned.' })
  const marker = new Error('cannot assign buffer id')
  const refusing = new Serializer()
  refusing._getSharedArrayBufferId = () => { throw marker }
  assert.throws(() => refusing.writeValue(storage), error => error === marker)
  return 'ok'
}

export function serializerReceiverCases() {
  function sample(name, operation, sourceVerificationTypes, verificationTypes) {
    const id = 'behavior/serializer-receiver-' + name
    const verifiedApis = Object.keys(verificationTypes)
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:v8'],
      apis: [...verifiedApis, ...Object.keys(sourceVerificationTypes)], verifiedApis,
      verificationTypes, sourceVerificationTypes, source: 'return (' + operation + ')(require)',
    }
  }
  return [
    sample('views', views, {
      'node:v8.Serializer.prototype._setTreatArrayBufferViewsAsHostObjects': 'call',
      'node:v8.Serializer.prototype._writeHostObject': 'callback',
      'node:v8.Deserializer.prototype._readHostObject': 'callback',
    }, {
      'node:v8.Serializer.prototype.writeHeader': 'call',
      'node:v8.Serializer.prototype.writeValue': 'call',
      'node:v8.Serializer.prototype.writeRawBytes': 'call',
      'node:v8.Serializer.prototype.writeUint32': 'call',
      'node:v8.Serializer.prototype.releaseBuffer': 'call',
      'node:v8.Deserializer.prototype.readHeader': 'call',
      'node:v8.Deserializer.prototype.readValue': 'call',
      'node:v8.Deserializer.prototype.readRawBytes': 'call',
      'node:v8.Deserializer.prototype.readUint32': 'call',
    }),
    sample('clone-error', cloneError, {
      'node:v8.Serializer.prototype._getDataCloneError': 'callback',
    }, {
      'node:v8.Serializer.prototype.writeValue': 'error',
    }),
    sample('shared', shared, {
      'node:v8.Serializer.prototype._getSharedArrayBufferId': 'callback',
    }, {
      'node:v8.Serializer.prototype.writeValue': 'call',
      'node:v8.Deserializer.prototype.transferArrayBuffer': 'call',
      'node:v8.Deserializer.prototype.readValue': 'error',
    }),
  ]
}
