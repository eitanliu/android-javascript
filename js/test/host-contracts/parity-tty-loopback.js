const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Socket } = require('node:net')
const { PassThrough } = require('node:stream')
const tty = require('node:tty')

// 原生测试入口传入新建 PTY 的两个描述符。Android 只接收本会话的逻辑编号，标准流不参与测试。
const master = Number(process.env.TEST_PTY_MASTER ?? 65536)
const slave = Number(process.env.TEST_PTY_SLAVE ?? 65537)
assert.equal(tty.isatty(master), true)
assert.equal(tty.isatty(slave), true)
const reader = new tty.ReadStream(slave)
const writer = new tty.WriteStream(master)
const pipelines = []
let closing = false
try {
  assert.ok(reader instanceof Socket && writer instanceof Socket)
  assert.ok(reader.isTTY && writer.isTTY)
  assert.deepEqual(writer.getWindowSize(), [80, 24])
  assert.equal(reader.setRawMode('io'), reader)
  assert.equal(reader.isRaw, true)
  assert.equal(reader.rawMode, 'io')
  const directions = [[reader, writer], [writer, reader]]
  for (const [source, target] of directions) {
    const ready = once(target, 'readable')
    source.write('abcd')
    await ready
    assert.equal(target.pause(), target)
    assert.equal(target.isPaused(), true)
    assert.equal(target.read(2).toString(), 'ab')
    assert.equal(target.read(2).toString(), 'cd')
    assert.equal(target.resume(), target)
    assert.equal(target.isPaused(), false)
    target.pause()
  }
  for (const [source, target] of directions) {
    const pipeline = target.compose(new PassThrough())
    pipelines.push(pipeline)
    pipeline.on('error', error => {
      if (!closing || error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
    })
    const next = once(pipeline, 'data')
    source.write('echo')
    const [chunk] = await next
    assert.equal(chunk.toString(), 'echo')
  }
  for (const stream of [reader, writer]) {
    await new Promise((resolve, reject) => {
      assert.equal(stream.end(error => error ? reject(error) : resolve()), stream)
    })
    assert.equal(stream.writableFinished, true)
  }
} finally {
  // 终端没有普通文件的自然 EOF，显式关闭最后的读取和组合管道。
  closing = true
  for (const pipeline of pipelines) pipeline.destroy()
  reader.destroy()
  writer.destroy()
}
'ok'
