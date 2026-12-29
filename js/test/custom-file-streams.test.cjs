const test = require('node:test')
const assert = require('node:assert/strict')
const sandbox = require('./sandbox.cjs')

// Node 24.24.0 对只有 writev 的单块写入会调用空的 _write，短向量重试的位置也受回调时序影响。
// 两种会话都用实际进度定位，确保重试后每个字节只落在内存目标的预期位置。
for (const memoryFileSystem of [false, true]) {
  test('customVectorWritesKeepOffsets' + (memoryFileSystem ? 'Memory' : ''), async t => {
    const run = await sandbox({}, {}, { memoryFileSystem })
    t.after(run.close)
    const result = await run(`
      const fs = require('node:fs')
      const { once } = require('node:events')
      const target = Buffer.alloc(10, 46)
      const trace = []
      const io = {
        writev(fd, buffers, position, callback) {
          trace.push(position)
          const bytes = Buffer.concat(buffers)
          const size = bytes.copy(target, position, 0, Math.min(2, bytes.length))
          setImmediate(callback, null, size, buffers)
        },
        close(fd, callback) { callback(null) },
      }
      const output = fs.createWriteStream(null, { fd: 909, start: 1, fs: io })
      const closed = once(output, 'close')
      await new Promise((resolve, reject) => output.write('ab', error => error ? reject(error) : resolve()))
      output.cork()
      output.write('cd')
      output.write('efg')
      output.end()
      await closed
      return [target.toString(), output.bytesWritten, output.pos, trace]
    `, true)
    assert.deepEqual(JSON.parse(result), ['.abcdefg..', 7, 8, [1, 3, 5, 7]])
  })
}
