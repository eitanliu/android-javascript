const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { zstdCompressSync, zstdDecompressSync, constants } = require('node:zlib')
const { buildSync } = require('esbuild')
const sandbox = require('./sandbox.cjs')

function fixture() {
  const dictionary = Buffer.from(Array.from({ length: 1000 }, (_, i) =>
    i.toString(36) + '-' + String.fromCharCode(i % 94 + 32)).join(' '))
  const input = Buffer.from(dictionary.subarray(1000, 1800).toString().repeat(2000))
  const encoded = zstdCompressSync(input, {
    dictionary, params: { [constants.ZSTD_c_contentSizeFlag]: 0 },
  })
  return { dictionary, input, encoded }
}

// 查询类、构造后直接销毁不加载资源。首次字典读取与之后的压缩共享同一实例，结果能交给原生解压。
test('zstdDictionaryLazyInterop', async t => {
  const { input, dictionary, encoded } = fixture()
  const run = await sandbox()
  t.after(run.close)
  const setup = `
    const z = require('node:zlib')
    const options = { dictionary: Buffer.from('${dictionary.toString('base64')}', 'base64') }
    const encoded = Buffer.from('${encoded.toString('base64')}', 'base64')
  `
  await run(setup + 'z.createZstdDecompress(options).destroy()', true)
  assert.deepEqual(run.codecRequests, [])
  const result = await run(setup + `
    const data = z.zstdDecompressSync(encoded, options)
    const packed = z.zstdCompressSync(data, options)
    return packed.toString('base64')
  `, true)
  assert.deepEqual(run.codecRequests, ['zstd'])
  assert.ok(zstdDecompressSync(Buffer.from(result, 'base64'), { dictionary }).equals(input))
  const disabled = await sandbox({}, {}, { wasmCodecs: false })
  t.after(disabled.close)
  await assert.rejects(disabled(setup + 'z.zstdDecompressSync(encoded, options)', true), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
  assert.deepEqual(disabled.codecRequests, [])
})

// 在独立模块实例上记录真实 WASM 分配。覆盖复用上次容量仍不足，以及下一轮分配失败时的清理。
test('zstdDictionaryReleasesAllocationsAcrossRetries', async () => {
  const base = path.resolve(__dirname, '..')
  const packageRoot = './node_modules/@bokuweb/zstd-wasm/dist/esm/'
  const bundle = buildSync({
    stdin: {
      resolveDir: base,
      contents: 'export { Module, initialize } from "' + packageRoot + 'module.js"\n' +
        'export { compressWithDictionary, decompressWithDictionary } from "./src/iter/zstd-dictionary.js"',
    },
    platform: 'node', format: 'cjs', bundle: true, write: false,
  })
  const isolated = { exports: {} }
  Function('module', 'require', bundle.outputFiles[0].text)(isolated, require)
  const api = isolated.exports
  await api.initialize(async () => readFileSync(path.resolve(base, packageRoot, 'zstd.wasm')))
  const engine = api.Module
  const { input, dictionary, encoded } = fixture()
  const allocations = new Set()
  const contexts = new Set()
  let left = Infinity
  let retries = 0
  const { _malloc, _free, _ZSTD_decompress_usingDict: decode } = engine
  engine._malloc = size => {
    if (left-- === 0) return 0
    const pointer = _malloc(size)
    assert.ok(pointer && !allocations.has(pointer))
    allocations.add(pointer)
    return pointer
  }
  engine._free = pointer => {
    assert.equal(allocations.delete(pointer), true)
    _free(pointer)
  }
  for (const type of ['CCtx', 'DCtx']) {
    const create = engine['_ZSTD_create' + type]
    const release = engine['_ZSTD_free' + type]
    engine['_ZSTD_create' + type] = () => {
      const context = create()
      contexts.add(context)
      return context
    }
    engine['_ZSTD_free' + type] = context => {
      assert.equal(contexts.delete(context), true)
      return release(context)
    }
  }
  engine._ZSTD_decompress_usingDict = (...args) => {
    const result = decode(...args)
    if (result === -70) retries++
    return result
  }
  const check = () => {
    assert.equal(allocations.size, 0)
    assert.equal(contexts.size, 0)
  }
  const compressed = api.compressWithDictionary(input, dictionary)
  check()
  assert.ok(zstdDecompressSync(compressed, { dictionary }).equals(input))
  assert.ok(api.decompressWithDictionary(encoded, dictionary).equals(input))
  assert.ok(retries > 0)
  check()
  assert.throws(() => api.decompressWithDictionary(encoded, Buffer.from('bad')), { code: 'ZSTD_error_corruption_detected' })
  check()
  for (const index of [0, 1, 2, 3]) {
    left = index
    assert.throws(() => api.decompressWithDictionary(encoded, dictionary), { code: 'ZSTD_error_memory_allocation' })
    check()
  }
})
