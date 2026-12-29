const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const input = Buffer.from('stream contract')

// 通过每个导出构造器的静态继承链实际创建流、执行管道并等待下游完成。
for (const Type of [crypto.Cipheriv, crypto.Decipheriv]) {
  const bridge = new Type.Stream()
  let delivered
  bridge.once('sample', value => { delivered = value })
  bridge.emit('sample', 42)
  assert.equal(delivered, 42)

  const source = new Type.Readable({
    read() {
      this.push(input)
      this.push(null)
    },
  })
  const output = []
  const sink = new Type.Writable({
    write(chunk, encoding, next) {
      output.push(chunk)
      next()
    },
  })
  const upper = new Type.Transform({
    transform(chunk, encoding, next) {
      next(null, chunk.toString().toUpperCase())
    },
  })
  const stages = Type.compose(upper, new Type.PassThrough())
  assert.equal(Type.isReadable(source), true)
  assert.equal(Type.isDisturbed(source), false)
  assert.equal(Type.isErrored(source), false)
  const finished = new Promise((resolve, reject) => Type.finished(sink, error => error ? reject(error) : resolve()))
  const pipeline = new Promise((resolve, reject) => {
    Type.pipeline(source, stages, sink, error => error ? reject(error) : resolve())
  })
  await Promise.all([finished, pipeline])
  assert.equal(Buffer.concat(output).toString(), 'STREAM CONTRACT')
  assert.equal(Type.isDisturbed(source), true)
  assert.equal(Type.isReadable(source), false)

  // 写入 Web 端并从对应读取端收回字节，关闭时还需要看到 EOF。
  const echo = new Type.Duplex({
    read() {},
    write(chunk, encoding, next) {
      this.push(chunk)
      next()
    },
    final(next) {
      this.push(null)
      next()
    },
  })
  const pair = Type.toWeb(echo)
  const reader = pair.readable.getReader()
  const writer = pair.writable.getWriter()
  const pending = reader.read()
  await writer.write(input)
  const chunk = await pending
  assert.equal(chunk.done, false)
  assert.ok(Buffer.from(chunk.value).equals(input))
  await writer.close()
  assert.equal((await reader.read()).done, true)
  reader.releaseLock()
  writer.releaseLock()

  // 分开触发 AbortSignal 和显式销毁，验证实际回调交付的错误。
  const controller = new AbortController()
  const aborted = new Type.PassThrough()
  const observed = new Promise(resolve => Type.finished(aborted, resolve))
  assert.ok(Type.addAbortSignal(controller.signal, aborted) === aborted)
  controller.abort()
  assert.equal((await observed).code, 'ABORT_ERR')
  assert.equal(Type.isErrored(aborted), true)
  const failure = new Error('stopped')
  const broken = new Type.PassThrough()
  const closed = new Promise(resolve => Type.finished(broken, resolve))
  Type.destroy(broken, failure)
  assert.equal(await closed, failure)
  assert.equal(Type.isErrored(broken), true)
}

// 实例 compose 以真实变换流为输入；输出与同一公开 API 的直接调用核对。
async function composed(stream, bytes) {
  const result = stream.compose(async function* (source) {
    for await (const chunk of source) yield Buffer.from(chunk)
  })
  stream.end(bytes)
  return Buffer.concat(await result.toArray())
}
for (const create of [
  () => crypto.createHash('sha256'),
  () => crypto.createHmac('sha256', 'stream-contract'),
]) {
  assert.ok((await composed(create(), input)).equals(create().update(input).digest()))
}
const key = crypto.randomBytes(32)
const iv = crypto.randomBytes(12)
const encoder = crypto.createCipheriv('aes-256-gcm', key, iv)
const encrypted = await composed(encoder, input)
const decoder = crypto.createDecipheriv('aes-256-gcm', key, iv)
decoder.setAuthTag(encoder.getAuthTag())
assert.ok((await composed(decoder, encrypted)).equals(input))
'ok'
