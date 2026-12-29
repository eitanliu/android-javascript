const assert = require('node:assert/strict')
const fs = require('node:fs')
const { Readable, Writable } = require('node:stream')
const { EventEmitter, once } = require('node:events')
const { buffer } = require('node:stream/consumers')

// 构造器和实例直接继承公开的流类型，旧名称仍指向同一构造器。
for (const [name, Base] of [['ReadStream', Readable], ['WriteStream', Writable], ['Utf8Stream', EventEmitter]]) {
  const Type = fs[name]
  assert.equal(Type.name, name)
  assert.equal(Object.getPrototypeOf(Type), Base)
  assert.equal(Object.getPrototypeOf(Type.prototype), Base.prototype)
  assert.equal(Type.prototype.constructor, Type)
  if (Base === EventEmitter) continue
  assert.equal(fs['File' + name], Type)
  assert.equal(Type.length, 2)
  assert.equal(Type.fromWeb, Base.fromWeb)
  assert.equal(Object.hasOwn(Type.prototype, '_destroy'), true)
  assert.equal(Object.hasOwn(Type.prototype, 'close'), true)
  assert.throws(() => new Type(null, { fd: -1 }), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => new Type(null), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.equal(fs.WriteStream.prototype.destroySoon, Writable.prototype.end)
assert.equal(Object.hasOwn(Readable, 'pipeline'), false)
assert.equal(require('node:stream').duplexPair.length, 1)
const stream = require('node:stream')
const originalPipeline = stream.pipeline
try {
  stream.pipeline = () => 'updated'
  assert.equal(fs.ReadStream.pipeline(), 'updated')
} finally {
  stream.pipeline = originalPipeline
}
assert.throws(() => fs.createWriteStream('invalid', { flush: 'yes' }), { code: 'ERR_INVALID_ARG_TYPE' })

const folder = fs.mkdtempSync('streams-')
const file = folder + '/content'
try {
  // cork 后统一提交排队的数据，destroySoon 也可以在结束前写入最后一块。
  const writer = fs.WriteStream(file, { flush: true })
  assert.ok(writer instanceof Writable)
  assert.equal(writer.pending, true)
  assert.equal(writer.flush, true)
  const events = []
  for (const event of ['open', 'ready', 'finish', 'close']) writer.on(event, () => events.push(event))
  const closed = once(writer, 'close')
  writer.cork()
  writer.write('ab')
  writer.write(Buffer.from('cd'))
  assert.equal(writer.destroySoon('ef'), writer)
  await closed
  assert.deepEqual(events, ['open', 'ready', 'finish', 'close'])
  assert.equal(writer.bytesWritten, 6)
  assert.equal(writer.fd, null)
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdef')

  // 外部描述符不重复打开，不保留路径和打开模式，关闭由调用方管理。
  const fd = fs.openSync(file, 'r')
  try {
    const input = fs.ReadStream(null, { fd, autoClose: false, start: 1, end: 3 })
    assert.equal(input.pending, false)
    assert.equal(input.path, undefined)
    assert.equal(input.flags, undefined)
    assert.equal(input.mode, undefined)
    const chunks = []
    input.on('data', chunk => chunks.push(chunk))
    await once(input, 'end')
    assert.equal(Buffer.concat(chunks).toString(), 'bcd')
    assert.equal(input.fd, fd)
    assert.equal(input.pos, 4)
    assert.equal(fs.fstatSync(fd).size, 6)
  } finally {
    fs.closeSync(fd)
  }
  const reader = new fs.ReadStream(file, { highWaterMark: 2 })
  assert.equal((await buffer(reader)).toString(), 'abcdef')
  assert.equal(reader.bytesRead, 6)

  // 文本阈值按字符长度计算，实际写入使用 UTF-8 字节。
  for (const sync of [false, true]) {
    const log = new fs.Utf8Stream({ dest: file, sync, append: false, minLength: 4, maxLength: 5 })
    await once(log, 'ready')
    assert.equal(log.mode, undefined)
    const dropped = []
    log.on('drop', value => dropped.push(value))
    log.write('中文')
    log.write('1234')
    assert.deepEqual(dropped, ['1234'])
    const closing = once(log, 'close')
    log.end()
    await closing
    assert.equal(log.writing, false)
    assert.equal(fs.readFileSync(file, 'utf8'), '中文')
    assert.throws(() => log.write('after'), { code: 'ERR_INVALID_STATE' })
  }
} finally {
  fs.rmSync(folder, { recursive: true, force: true })
}
'ok'
