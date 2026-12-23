const test = require('node:test')
const assert = require('node:assert/strict')
const native = require('node:zlib')
const sandbox = require('./sandbox.cjs')

// 由系统兼容层分块刷新后交给原生解压，检查块边界、连续刷新和空块。
test('streamFlushInterop', async t => {
  const run = await sandbox()
  t.after(run.close)
  for (const mode of ['Brotli', 'Zstd']) {
    const data = await run(`
      const z = require('zlib')
      const sink = z.create${mode}Compress()
      const output = require('stream/consumers').buffer(sink)
      for (const n of [0, 1, 65536, 65537]) {
        sink.write(Buffer.alloc(n, 42))
        await new Promise((resolve, reject) => sink.flush(error => error ? reject(error) : resolve()))
      }
      sink.end('done')
      ;(await output).toString('base64')
    `, true)
    const unpack = mode === 'Brotli' ? native.brotliDecompressSync : native.zstdDecompressSync
    assert.deepEqual(unpack(Buffer.from(data, 'base64')), Buffer.concat([Buffer.alloc(131074, 42), Buffer.from('done')]))
  }
})

// 双向互操作验证使用原生 Node 编解码，压缩字节本身不要求相同。
test('compressionInterop', async () => {
  const run = await sandbox()
  for (const name of ['brotli', 'zstd']) {
    for (const text of ['', 'Node.js 你好', 'sample'.repeat(1024)]) {
      const a = native[name + 'CompressSync'](Buffer.from(text)).toString('base64')
      assert.equal(await run("require('zlib')." + name + "DecompressSync(Buffer.from('" + a + "', 'base64')).toString()"), text)
      const b = await run("require('zlib')." + name + "CompressSync(" + JSON.stringify(text) + ").toString('base64')")
      assert.equal(native[name + 'DecompressSync'](Buffer.from(b, 'base64')).toString(), text)
    }
  }
})

// 无 WebAssembly 特性的设备仍能运行基础脚本和 gzip。
test('portableFallback', async () => {
  const run = await sandbox({}, {}, { wasmCodecs: false })
  assert.equal(await run("typeof require('zlib').brotliCompressSync"), 'undefined')
  assert.equal(await run("const z = require('zlib'); z.gunzipSync(z.gzipSync('ok')).toString()"), 'ok')
})
