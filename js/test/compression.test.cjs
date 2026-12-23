const test = require('node:test')
const assert = require('node:assert/strict')
const native = require('node:zlib')
const sandbox = require('./sandbox.cjs')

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
