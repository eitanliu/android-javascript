const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')

// 所有路径和编号只属于本例的内存回调，不打开系统文件，也不接管实际文件描述符。
const source = Buffer.from('abcdef')
const reads = []
const readerIO = {
  open(path, flags, mode, done) {
    assert.equal(this, readerIO)
    reads.push(['open', path, flags, mode])
    setImmediate(done, null, 901)
  },
  read(fd, bytes, offset, length, position, done) {
    assert.equal(this, readerIO)
    assert.ok(Buffer.isBuffer(bytes))
    reads.push(['read', fd, offset, length, position])
    const count = source.copy(bytes, offset, position, position + length)
    setImmediate(done, null, count, bytes)
  },
  close(fd, done) {
    assert.equal(this, readerIO)
    reads.push(['close', fd])
    setImmediate(done, null)
  },
}
const input = fs.createReadStream('virtual-in', { fs: readerIO, start: 1, end: 4, highWaterMark: 3, mode: 0o640 })
const chunks = []
assert.ok(input instanceof fs.ReadStream)
assert.equal(input.pending, true)
input.on('open', fd => reads.push(['opened', fd]))
input.on('ready', () => reads.push(['ready', input.pending]))
input.on('data', chunk => chunks.push(chunk))
input.on('end', () => reads.push(['end', input.bytesRead]))
await once(input, 'close')
assert.equal(Buffer.concat(chunks).toString(), 'bcde')
assert.equal(input.pos, 5)
assert.equal(input.fd, null)
assert.deepEqual(reads, [
  ['open', 'virtual-in', 'r', 0o640], ['opened', 901], ['ready', false],
  ['read', 901, 0, 3, 1], ['read', 901, 0, 1, 4], ['end', 4], ['close', 901],
])

// 合并写保留分块，flush 在 finish 之后、close 之前完成。
const writes = []
const writerIO = {
  open(path, flags, mode, done) {
    assert.equal(this, writerIO)
    writes.push(['open', path, flags, mode])
    done(null, 902)
  },
  writev(fd, buffers, position, done) {
    assert.equal(this, writerIO)
    assert.ok(buffers.every(chunk => Buffer.isBuffer(chunk)))
    writes.push(['writev', fd, buffers.map(chunk => chunk.toString()), position])
    setImmediate(done, null, Buffer.concat(buffers).length, buffers)
  },
  fsync(fd, done) {
    assert.equal(this, writerIO)
    writes.push(['fsync', fd])
    setImmediate(done, null)
  },
  close(fd, done) {
    assert.equal(this, writerIO)
    writes.push(['close', fd])
    setImmediate(done, null)
  },
}
const output = fs.createWriteStream('virtual-out', { fs: writerIO, flush: true, start: 7, flags: 'w+', mode: 0o600 })
assert.ok(output instanceof fs.WriteStream)
output.on('open', fd => writes.push(['opened', fd]))
output.on('ready', () => writes.push(['ready', output.pending]))
output.on('finish', () => writes.push(['finish', output.bytesWritten]))
const completed = once(output, 'close')
output.cork()
output.write('ab')
output.write(Buffer.from('cd'))
output.end('ef')
await completed
assert.equal(output.pos, 13)
assert.equal(output.fd, null)
assert.deepEqual(writes, [
  ['open', 'virtual-out', 'w+', 0o600], ['opened', 902], ['ready', false],
  ['writev', 902, ['ab', 'cd', 'ef'], 7], ['finish', 6], ['fsync', 902], ['close', 902],
])

// 数字 fd 跳过 open。短写和 EAGAIN 后只重发尚未写入的范围。
const attempts = []
const partial = new fs.WriteStream(null, {
  fd: 903, start: 5,
  fs: {
    write(fd, data, offset, size, position, done) {
      attempts.push([fd, data.toString(), offset, size, position])
      if (attempts.length === 1) setImmediate(done, Object.assign(new Error('retry'), { code: 'EAGAIN' }), 0, data)
      else setImmediate(done, null, Math.min(2, size), data)
    },
    close(fd, done) {
      attempts.push(['close', fd])
      done(null)
    },
  },
})
assert.equal(partial.pending, false)
assert.equal(partial.path, undefined)
const finished = once(partial, 'close')
partial.end('abcde')
await finished
assert.equal(partial.bytesWritten, 5)
assert.deepEqual(attempts, [
  [903, 'abcde', 0, 5, 5], [903, 'abcde', 0, 5, 5], [903, 'cde', 0, 3, 7], [903, 'e', 0, 1, 9], ['close', 903],
])

// 销毁时仍须等待已提交的 read，延迟完成的数据不能再交付给消费者。
const lifecycle = []
const reading = Promise.withResolvers()
const delayed = new fs.ReadStream(null, {
  fd: 904,
  fs: {
    read(fd, data, offset, size, position, done) {
      lifecycle.push(['read', fd])
      reading.resolve(() => {
        lifecycle.push('complete')
        done(null, 1, data)
      })
    },
    close(fd, done) {
      lifecycle.push(['close', fd])
      done(null)
    },
  },
})
delayed.on('data', () => lifecycle.push('unexpected data'))
const close = once(delayed, 'close')
const release = await reading.promise
delayed.destroy()
release()
await close
assert.deepEqual(lifecycle, [['read', 904], 'complete', ['close', 904]])
assert.equal(delayed.bytesRead, 0)

// autoClose:false 的读取错误只交付一次，显式销毁后才调用 close。
const readError = new Error('read failed')
const errors = []
const failedRead = fs.createReadStream(null, {
  fd: 908, autoClose: false,
  fs: {
    read(fd, data, offset, size, position, done) { done(readError) },
    close(fd, done) { errors.push('close'); done(null) },
  },
})
failedRead.on('error', error => errors.push(error))
const failed = once(failedRead, 'error')
failedRead.resume()
await failed
assert.equal(failedRead.destroyed, false)
assert.equal(failedRead.fd, 908)
const released = once(failedRead, 'close')
failedRead.destroy()
await released
assert.deepEqual(errors, [readError, 'close'])

// 打开失败没有句柄要关闭。刷新失败仍需执行 close，若 close 也失败，传递最后的关闭错误。
const openError = new Error('failed to open')
let closes = 0
const broken = fs.createReadStream('virtual-error', {
  fs: {
    open(file, flags, mode, done) { done(openError) },
    read() { throw Error('read after open failure') },
    close(fd, done) { closes++; done(null) },
  },
})
const openFailure = once(broken, 'error')
const openClosed = new Promise(resolve => broken.once('close', resolve))
assert.equal((await openFailure)[0], openError)
await openClosed
assert.equal(closes, 0)
for (const failClose of [false, true]) {
  const syncError = new Error('sync')
  const closeError = new Error('close')
  const io = {
    write(fd, data, offset, size, position, done) { done(null, size, data) },
    fsync(fd, done) { done(syncError) },
    close(fd, done) { closes++; done(failClose ? closeError : null) },
  }
  const stream = fs.createWriteStream(null, { fs: io, fd: 905, flush: true })
  const failure = once(stream, 'error')
  const ending = new Promise(resolve => stream.once('close', resolve))
  stream.end('item')
  assert.equal((await failure)[0], failClose ? closeError : syncError)
  await ending
  assert.equal(stream.fd, null)
}
assert.equal(closes, 2)

let retries = 0
const blocked = fs.createWriteStream(null, {
  fd: 906,
  fs: {
    write(fd, data, offset, size, position, done) {
      retries++
      done(null, 0, data)
    },
    close(fd, done) { done(null) },
  },
})
const stalled = once(blocked, 'error')
const stopped = new Promise(resolve => blocked.once('close', resolve))
blocked.end('blocked')
assert.equal((await stalled)[0].code, 'ERR_SYSTEM_ERROR')
await stopped
assert.equal(retries, 6)
assert.equal(blocked.bytesWritten, 0)

// autoClose:false 时允许省略 close，finish 后编号仍由调用方持有。
const retained = fs.createWriteStream(null, {
  fd: 907, autoClose: false,
  fs: {
    write(fd, data, offset, size, position, done) { done(null, size, data) },
  },
})
const retainedFinish = once(retained, 'finish')
retained.end('done')
await retainedFinish
assert.equal(retained.fd, 907)
assert.equal(retained.bytesWritten, 4)

for (const [factory, operations, name, options] of [
  [fs.createReadStream, {}, 'open'],
  [fs.createReadStream, { open() {} }, 'read'],
  [fs.createReadStream, { open() {}, read() {} }, 'close'],
  [fs.createWriteStream, { open() {} }, 'write'],
  [fs.createWriteStream, { ...writerIO, writev: 'bad' }, 'writev'],
  [fs.createWriteStream, { ...writerIO, fsync: null }, 'fsync', { flush: true }],
  [fs.createWriteStream, { ...writerIO, fsync: null }, 'fsync', { flush: false }],
]) {
  assert.throws(() => factory('virtual', { fs: operations, ...options }), error =>
    error.code === 'ERR_INVALID_ARG_TYPE' && error.message.includes('options.fs.' + name))
}
'ok'
