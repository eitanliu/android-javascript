const assert = require('node:assert/strict')
const { Readable, Writable, Duplex, Transform, PassThrough } = require('node:stream')
const { inspect } = require('node:util')

// 读写两侧在构造时校验默认编码。配置只读、子类和实现共用的原型也必须可用。
for (const Type of [Readable, Writable, Duplex, Transform, PassThrough]) {
  for (const defaultEncoding of ['', false, 0, Symbol('encoding'), 'not-an-encoding']) {
    assert.throws(() => new Type({ defaultEncoding }), { name: 'TypeError', code: 'ERR_UNKNOWN_ENCODING' })
  }
  let reads = 0
  const options = Object.freeze({
    get defaultEncoding() {
      assert.equal(this, options)
      reads++
      return 'utf-8'
    },
  })
  const instance = new Type(options)
  assert.equal(instance.constructor, Type)
  assert.equal(reads, Type === Readable || Type === Writable ? 1 : 2)
  if (instance instanceof Readable) assert.equal(instance._readableState.defaultEncoding, 'utf8')
  if (instance instanceof Writable) assert.equal(instance._writableState.defaultEncoding, 'utf8')
  instance.destroy()
}
assert.ok(new Duplex() instanceof Writable)
assert.equal(Object.getPrototypeOf(Duplex), Readable)
assert.throws(() => Readable.from([], { defaultEncoding: false }), { code: 'ERR_UNKNOWN_ENCODING' })
class Writer extends Writable {
  _write(chunk, encoding, done) {
    this.record = [Buffer.isBuffer(chunk), encoding, chunk.toString('hex')]
    done()
  }
}
const writer = new Writer({ defaultEncoding: 'hex' })
writer.write('4142')
assert.deepEqual(writer.record, [true, 'buffer', '4142'])
writer.setDefaultEncoding('UTF-8')
writer.end('C')
assert.deepEqual(writer.record, [true, 'buffer', '43'])
const stream = new Readable({ read() {}, defaultEncoding: 'hex' })
stream.push('41')
stream.push('B', 'utf8')
stream.push(null)
assert.equal(stream.read().toString(), 'AB')

// 多字节视图只写入指定范围，不能逐元素截断或把底层缓冲区的前后字节一起发送。
const input = Uint8Array.of(7, 9, 65, 66, 67, 68, 8)
for (const chunk of [new Int16Array(input.buffer, 2, 2), new DataView(input.buffer, 2, 4)]) {
  const binary = new Writer()
  binary.end(chunk)
  assert.deepEqual(binary.record, [true, 'buffer', '41424344'])
  const objects = new Writable({
    objectMode: true,
    write(value, encoding, done) {
      assert.equal(value, chunk)
      assert.equal(encoding, undefined)
      assert.equal(this._writableState.defaultEncoding, 'utf8')
      done()
    },
  })
  objects.end(chunk)
}
assert.throws(() => new Writer().write('test', 'buffer'), { code: 'ERR_UNKNOWN_ENCODING' })
const incomplete = new Readable({ read() {} })
incomplete.push(Buffer.of(0xe4, 0xb8))
incomplete.push(null)
incomplete.setEncoding('utf8')
assert.equal(incomplete.read(), '�')

// resume 与管道的错误均通过统一任务队列交付，不能等到下一轮定时器才处理。
const log = []
const ordered = new Readable({ read() {} })
ordered.push('first')
ordered.on('data', chunk => log.push(chunk.toString()))
process.nextTick(() => log.push('tick'))
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(log, ['first', 'tick'])
ordered.destroy()
const failed = new Writable({ write() { throw Error('write failed') } })
const failure = new Promise(resolve => failed.once('error', resolve))
Readable.from(['value']).pipe(failed)
assert.equal((await failure).message, 'write failed')
assert.equal(failed.destroyed, true)
const corked = new Duplex({ read() {}, write(chunk, encoding, done) { done() } })
corked.cork()
const pending = new Promise(resolve => corked.write('held', resolve))
corked.destroy()
assert.equal((await pending).code, 'ERR_STREAM_DESTROYED')

// 迭代器按当前排序位置继续读取，外部修改返回的键值对不会篡改原始字段。
const headers = new Headers([['B', '2'], ['A', '1']])
const iterator = headers.entries()
const first = iterator.next()
first.value[1] = 'different'
assert.equal(headers.get('a'), '1')
headers.delete('A')
headers.append('C', '3')
assert.deepEqual(iterator.next(), { value: ['c', '3'], done: false })
assert.equal(iterator.next().done, true)
headers.append('D', '4')
assert.deepEqual(iterator.next(), { value: ['d', '4'], done: false })
assert.equal(Object.prototype.toString.call(iterator), '[object Headers Iterator]')
assert.equal(headers[Symbol.iterator], headers.entries)
assert.equal(headers.forEach.length, 1)
const visits = []
headers.forEach(function (value, name, owner) {
  assert.equal(this, visits)
  assert.equal(owner, headers)
  this.push([name, value])
}, visits)
assert.deepEqual(visits, [...headers])

const copy = new Headers(headers)
headers.set('b', 'changed')
assert.equal(inspect(copy), "Headers { B: '2', C: '3', D: '4' }")
assert.equal(inspect(headers), "Headers { b: 'changed', C: '3', D: '4' }")
for (const method of ['get', 'has', 'set', 'delete', 'append', 'forEach']) {
  assert.throws(() => headers[method](), TypeError)
  assert.throws(() => Headers.prototype[method].call(null), { code: 'ERR_INVALID_THIS' })
}
assert.throws(() => new Headers(['ab']), TypeError)
assert.throws(() => new Headers({ name: Symbol('x') }), TypeError)
assert.throws(() => new Headers(null), TypeError)
assert.throws(() => headers.set('x', '中'), TypeError)
assert.equal(headers.get('x'), null)
'ok'
