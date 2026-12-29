const assert = require('node:assert/strict')
const test = require('node:test')
const native = require('node:zlib')
const sandbox = require('./sandbox.cjs')

// 只在当前沙箱观察实际实例化次数。请求记录还可发现读取了资源却未执行的情况。
async function session(t, { enabled = true, failFirst = false, wasmCodecs = true } = {}) {
  const run = await sandbox({}, {}, { experimentalStreamIter: enabled, wasmCodecs })
  t.after(run.close)
  assert.deepEqual(run.codecRequests, [])
  await run(`
    globalThis.instances = 0
    const instantiate = WebAssembly.instantiate
    WebAssembly.instantiate = function (...args) {
      instances++
      if (${failFirst} && instances === 1) return Promise.reject(Error('codec initialization failed'))
      return Reflect.apply(instantiate, this, args)
    }
  `, true)
  return run
}

async function loaded(run, ...requests) {
  assert.deepEqual(run.codecRequests, requests)
  assert.deepEqual(run.runtimeRequests, [])
  assert.equal(await run('instances'), String(requests.length))
}

// 修改脚本可见的启动参数不能注册实验模块。带前缀和裸名称分别遵循内置模块和包的失败语义。
test('iterCodecsRequireStartupFlag', async t => {
  const run = await session(t, { enabled: false })
  assert.equal(await run(`
    const assert = require('node:assert/strict')
    const { isBuiltin } = require('node:module')
    process.execArgv.push('--experimental-stream-iter')
    for (const name of ['stream/iter', 'zlib/iter']) {
      assert.equal(isBuiltin(name), false)
      assert.equal(isBuiltin('node:' + name), false)
      assert.throws(() => require(name), { code: 'MODULE_NOT_FOUND' })
      assert.throws(() => require('node:' + name), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
      await assert.rejects(import(name), { code: 'ERR_MODULE_NOT_FOUND' })
      await assert.rejects(import('node:' + name), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
    }
    return 'ok'
  `, true), 'ok')
  await loaded(run)
})

// 模块导入、引用同步函数和创建未消费的异步管道都不能预取 WASM。
test('iterCodecImportsStayLazy', async t => {
  const run = await session(t)
  assert.equal(await run(`
    import streams, { pull } from 'stream/iter'
    import codecs, { compressBrotli as brotli, compressZstdSync as zstd } from 'node:zlib/iter'
    const assert = require('node:assert/strict')
    assert.equal(streams, require('node:stream/iter'))
    assert.equal(codecs, require('zlib/iter'))
    assert.equal(brotli, codecs.compressBrotli)
    assert.equal(zstd, codecs.compressZstdSync)
    if (false) zstd()
    const unused = pull('unread', brotli(), codecs.compressZstd())
    return typeof unused[Symbol.asyncIterator]
  `, true), 'function')
  await loaded(run)
})

// Gzip、Deflate 和 Zstd 解码走纯 JS，未提供 WASM 编解码资源时也可消费。
test('iterPortableTransformsNeedNoWasm', async t => {
  const frame = native.zstdCompressSync('测试').toString('base64')
  for (const wasmCodecs of [true, false]) {
    const run = await session(t, { wasmCodecs })
    assert.equal(await run(`
      const { pull, pullSync, text, textSync } = require('node:stream/iter')
      const codecs = require('zlib/iter')
      const input = Buffer.from('${frame}', 'base64')
      const result = textSync(pullSync(input, codecs.decompressZstdSync(),
        codecs.compressDeflateSync(), codecs.decompressDeflateSync(),
        codecs.compressGzipSync(), codecs.decompressGzipSync()))
      return text(pull(result, codecs.compressGzip(), codecs.decompressGzip(),
        codecs.compressDeflate(), codecs.decompressDeflate()))
    `, true), '测试')
    await loaded(run)
  }
})

// 同步工厂经静态导入或 CommonJS 别名首次调用，后续普通 zlib 与迭代管道复用同一实例。
test('iterSyncCodecAliasesShareTheSessionLoader', async t => {
  for (const format of ['Brotli', 'Zstd']) {
    const name = format.toLowerCase()
    for (const declaration of [
      `import { compress${format}Sync as encode } from 'node:zlib/iter'`,
      `const { compress${format}Sync: encode } = require('zlib/iter')`,
    ]) {
      const run = await session(t)
      const encoded = await run(`
        ${declaration}
        const { pullSync, bytesSync } = require('stream/iter')
        const descriptor = encode()
        return Buffer.from(bytesSync(pullSync('batch', descriptor))).toString('base64')
      `, true)
      assert.equal(native[name + 'DecompressSync'](Buffer.from(encoded, 'base64')).toString(), 'batch')
      await loaded(run, name)
      assert.equal(await run(`
        const { pull, text } = require('node:stream/iter')
        const { decompress${format} } = require('node:zlib/iter')
        return text(pull(require('node:zlib').${name}CompressSync('classic'), decompress${format}()))
      `, true), 'classic')
      await loaded(run, name)
    }
  }
})

// 并发冷启动共享一次加载。两个编解码器按使用顺序分别初始化，互不预取。
test('iterConcurrentCodecsInitializeOncePerFormat', async t => {
  const run = await session(t)
  const requests = []
  for (const format of ['Brotli', 'Zstd']) {
    assert.equal(await run(`
      const { pull, text } = require('stream/iter')
      const { compress${format}, decompress${format} } = require('zlib/iter')
      const pack = compress${format}()
      const unpack = decompress${format}()
      const outputs = await Promise.all(['left', 'right'].map(value => text(pull(value, pack, unpack))))
      return outputs.join('/')
    `, true), 'left/right')
    requests.push(format.toLowerCase())
    await loaded(run, ...requests)
  }
})

// 第一次实例化失败时丢弃失败的 Promise。再次消费应重新加载，之后保持已初始化。
test('iterCodecInitializationCanRetry', async t => {
  for (const format of ['Brotli', 'Zstd']) {
    const run = await session(t, { failFirst: true })
    const name = format.toLowerCase()
    const script = `
      const { bytes, pull } = require('node:stream/iter')
      const { compress${format} } = require('node:zlib/iter')
      return Buffer.from(await bytes(pull('retry', compress${format}()))).toString('base64')
    `
    await assert.rejects(run(script, true), /codec initialization failed/)
    await loaded(run, name)
    for (let attempt = 0; attempt < 2; attempt++) {
      const encoded = await run(script, true)
      assert.equal(native[name + 'DecompressSync'](Buffer.from(encoded, 'base64')).toString(), 'retry')
      await loaded(run, name, name)
    }
  }
})
