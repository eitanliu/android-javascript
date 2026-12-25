const test = require('node:test')
const assert = require('node:assert/strict')
const native = require('node:zlib')
const sandbox = require('./sandbox.cjs')

// 启动、访问模块、跳过分支、gzip 和 Zstd 解压都不应读取 WASM。
test('unusedCodecsStayUnloaded', async t => {
  const run = await sandbox()
  t.after(run.close)
  assert.deepEqual(run.codecRequests, [])
  const frame = native.zstdCompressSync('ok').toString('base64')
  assert.equal(await run(`
    const z = require('node:zlib')
    if (false) z.brotliCompressSync('unused')
    const table = { pack: z.brotliCompressSync, read() { return this === table } }
    if (!table[['re', 'ad'].join('')]()) throw Error('Lost receiver')
    z.createZstdCompress().destroy()
    z.gunzipSync(z.gzipSync(z.zstdDecompressSync(Buffer.from('${frame}', 'base64')))).toString()
  `, true), 'ok')
  assert.deepEqual(run.codecRequests, [])
})

// 首次同步调用直接返回 Buffer，同一会话每种算法只取一次资源。
test('lazySyncCodecs', async t => {
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run(`
    const { brotliCompressSync: pack, brotliDecompressSync: unpack } = require('zlib')
    const data = pack('ok')
    Buffer.isBuffer(data) && unpack(data).toString()
  `, true), 'ok')
  assert.deepEqual(run.codecRequests, ['brotli'])
  assert.equal(await run(`
    import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
    zstdDecompressSync(zstdCompressSync('ok')).toString()
  `, true), 'ok')
  assert.deepEqual(run.codecRequests, ['brotli', 'zstd'])
})

// 动态取得的同步函数在冷启动时也只求值一次，直接交付 Buffer 并同步抛出异常。
test('dynamicSyncCodecFirstCall', async t => {
  for (const name of ['brotliCompressSync', 'brotliDecompressSync', 'zstdCompressSync']) {
    const run = await sandbox()
    t.after(run.close)
    const input = name === 'brotliDecompressSync' ? native.brotliCompressSync('hello') : Buffer.from('hello')
    const result = await run(`
      const z = require('node:zlib')
      let calls = 0
      const table = { run: Reflect.get(z, '${name}') }
      const output = table.run((calls++, Buffer.from('${input.toString('base64')}', 'base64')))
      if (!Buffer.isBuffer(output) || calls !== 1) throw Error('Expected a single synchronous call')
      require('assert').throws(() => table.run(123), { code: 'ERR_INVALID_ARG_TYPE' })
      output.toString('base64')
    `, true)
    const bytes = Buffer.from(result, 'base64')
    const decoded = name === 'brotliDecompressSync' ? bytes :
      name === 'brotliCompressSync' ? native.brotliDecompressSync(bytes) : native.zstdDecompressSync(bytes)
    assert.equal(decoded.toString(), 'hello')
    assert.deepEqual(run.codecRequests, [name.startsWith('brotli') ? 'brotli' : 'zstd'])
  }
})

// 每条转发路径在独立会话中首次使用，未命中的另一种算法保持未加载。
test('forwardedSyncCodecs', async t => {
  for (const source of [
    "const [pack] = [z.brotliCompressSync]; return pack('ok')",
    "const table = [z.zstdCompressSync, z.brotliCompressSync]; return table[Number(true)]('ok')",
    "const { [key]: pack } = z; return pack('ok')",
    "const pack = key.startsWith('b') ? z.brotliCompressSync : z.zstdCompressSync; return pack('ok')",
    "function invoke(fn) { return fn('ok') } return invoke(Reflect.get(z, key))",
    "const pack = Reflect.get(z, key).bind(null); return pack('ok')",
    "return Reflect.apply(Reflect.get(z, key), null, ['ok'])",
  ]) {
    const run = await sandbox({}, {}, { memoryFileSystem: true })
    t.after(run.close)
    const result = await run(`
      const z = require('zlib')
      const key = ['brotli', 'CompressSync'].join('')
      const output = (() => { ${source} })()
      Buffer.isBuffer(output) && output.toString('base64')
    `, true)
    assert.equal(native.brotliDecompressSync(Buffer.from(result, 'base64')).toString(), 'ok', source)
    assert.deepEqual(run.codecRequests, ['brotli'])
  }
})

// 并发首次调用共享一次加载，独立会话不共享初始化状态。
test('concurrentCodecRequests', async t => {
  for (let i = 0; i < 2; i++) {
    const run = await sandbox()
    t.after(run.close)
    assert.equal(await run(`
      const z = require('zlib')
      const pack = require('util').promisify(z.zstdCompress)
      const result = await Promise.all([pack('a'), pack('b')])
      result.map(data => z.zstdDecompressSync(data).toString()).join('')
    `, true), 'ab')
    assert.deepEqual(run.codecRequests, ['zstd'])
  }
})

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
