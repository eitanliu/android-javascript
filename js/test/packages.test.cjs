const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const sandbox = require('./sandbox.cjs')

// 直接装入 npm 安装的 ms 包及其清单。
test('installedPackage', async () => {
  const base = path.dirname(require.resolve('ms'))
  const run = await sandbox({
    'node_modules/ms/package.json': fs.readFileSync(path.join(base, 'package.json'), 'utf8'),
    'node_modules/ms/index.js': fs.readFileSync(path.join(base, 'index.js'), 'utf8'),
    'package.json': '{"main":"src/app.js"}',
    'src/app.js': "module.exports = require('ms')('2h')",
  })
  assert.equal(await run("require('.')"), '7200000')
})

// 验证条件导出、嵌套查找、子路径和缓存。
test('packageExports', async () => {
  const run = await sandbox({
    'node_modules/@demo/pkg/package.json': JSON.stringify({
      exports: { '.': { require: './entry.cjs', default: './other.js' }, './lib/*': './src/*.js' },
    }),
    'node_modules/@demo/pkg/entry.cjs': "module.exports = require('dep')",
    'node_modules/@demo/pkg/src/x.js': 'module.exports = 42',
    'node_modules/@demo/pkg/node_modules/dep/index.js': 'module.exports = 7',
    'node_modules/dep/index.js': 'module.exports = 1',
    'node_modules/@demo/pkg/private.js': 'module.exports = 9',
  })
  assert.equal(await run("require('@demo/pkg')"), '7')
  assert.equal(await run("require('@demo/pkg/lib/x')"), '42')
  assert.equal(await run("require('dep')"), '1')
  await assert.rejects(run("require('@demo/pkg/private')"), /not exported/)
  await assert.rejects(run("require('node:unknown')"), /Unsupported builtin/)
})

// 循环依赖可读取部分导出，失败模块必须可重试。
test('moduleCache', async () => {
  const run = await sandbox({
    'a.js': "exports.x = 1; exports.y = require('./b')",
    'b.js': "module.exports = require('./a').x + 1",
    'retry.js': "if (!globalThis.tried) { globalThis.tried = true; throw Error('first') } module.exports = 42",
  })
  assert.equal(await run("require('./a').y"), '2')
  assert.equal(await run("require('./a') === require('./a.js')"), 'true')
  await assert.rejects(run("require('./retry')"), /first/)
  assert.equal(await run("require('./retry')"), '42')
})

// 预打包带 npm 依赖的 TypeScript 与 ESM 入口。
test('bundleEsm', async () => {
  const out = '../build/javascript-test/module.cjs'
  execFileSync(process.execPath, ['bundle.mjs', 'test/entry.ts', out])
  const run = await sandbox({ 'entry.cjs': fs.readFileSync(out, 'utf8') })
  assert.equal(await run("require('./entry').default"), '60000')
})
