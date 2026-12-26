const assert = require('node:assert/strict')
const test = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { stripTypeScriptTypes } = require('node:module')
const sandbox = require('./sandbox.cjs')

// 构建产物应独立保存转换器和 WASM，并同时带上包装器与 SWC 的原始许可。
test('typescriptTransformAssetsAndNotices', () => {
  const assets = join(__dirname, '../../build/javascript-test/javascript/runtime')
  const pkg = join(__dirname, '../node_modules/amaro')
  const notice = readFileSync(join(assets, 'NOTICE.txt'), 'utf8')
  const bytes = readFileSync(join(assets, 'amaro.wasm'))
  assert.ok(WebAssembly.validate(bytes))
  for (const name of ['bootstrap.js', 'amaro.js']) {
    assert.ok(!readFileSync(join(assets, name), 'utf8').includes(bytes.subarray(0, 96).toString('base64')))
  }
  for (const file of ['LICENSE.md', 'dist/LICENSE']) {
    assert.ok(notice.includes(readFileSync(join(pkg, file), 'utf8')))
  }
})

// 仅实际转换才触发资源请求。无效选项、未执行分支、普通擦除和未改写的首次调用都不预取资源。
test('typescriptTransformLoadsOnFirstUse', async t => {
  const run = await sandbox()
  t.after(run.close)
  const before = await run(`
    globalThis.compiles = 0
    WebAssembly.Module = new Proxy(WebAssembly.Module, {
      construct(Type, args) {
        compiles++
        return Reflect.construct(Type, args)
      },
    })
    const { stripTypeScriptTypes: strip } = require('node:module')
    if (false) strip('enum A { a }', { mode: 'transform' })
    try {
      strip('', { mode: 'transform', sourceMap: 1 })
    } catch (error) {
      if (error.code !== 'ERR_INVALID_ARG_TYPE') throw error
    }
    return [strip('let a: number'), compiles]
  `, true)
  assert.deepEqual(JSON.parse(before), [stripTypeScriptTypes('let a: number'), 0])
  const indirect = "new Function('strip', 'return strip(\"const n: number = 1\", {mode:\"transform\"})')(require('module').stripTypeScriptTypes)"
  await assert.rejects(run(indirect, true), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
  assert.deepEqual(run.runtimeRequests, [])
  const mapped = await run(`
    const { stripTypeScriptTypes: strip } = require('module')
    const transform = strip.bind(null)
    let reads = 0
    const output = transform('const n: number = 1', { get mode() { reads++; return 'transform' } })
    return [typeof output, output, reads, compiles]
  `, true)
  assert.deepEqual(JSON.parse(mapped), ['string', 'const n = 1;\n', 1, 1])
  assert.equal(await run(indirect, true), 'const n = 1;\n')
  assert.equal(await run('compiles'), '1')
  assert.deepEqual(run.runtimeRequests, ['amaro.js', 'amaro.wasm'])
})

// 首次调用可来自静态 ESM 导入或 CommonJS 别名，返回值应与同版本原生转换器逐字节一致。
test('typescriptTransformProjectImports', async t => {
  const input = 'export enum 颜色 { 红, 绿 = 4, 蓝 }'
  const options = { mode: 'transform', sourceMap: true, sourceUrl: '项目/入口.ts' }
  const args = JSON.stringify(input) + ', ' + JSON.stringify(options)
  const expected = stripTypeScriptTypes(input, options)
  for (const memoryFileSystem of [false, true]) {
    for (const [file, source] of [
      ['entry.mjs', "import { stripTypeScriptTypes as convert } from 'node:module'; export default convert(" + args + ')'],
      ['entry.cjs', "const { stripTypeScriptTypes: convert } = require('module'); module.exports = convert(" + args + ')'],
    ]) {
      const run = await sandbox({ [file]: source }, {}, { memoryFileSystem })
      t.after(run.close)
      assert.deepEqual(run.runtimeRequests, [])
      assert.equal(await run("return (await import('./" + file + "')).default", true), expected)
      assert.deepEqual(run.runtimeRequests, ['amaro.js', 'amaro.wasm'])
    }
  }
})
