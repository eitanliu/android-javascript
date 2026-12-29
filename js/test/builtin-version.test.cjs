const assert = require('node:assert/strict')
const { test } = require('node:test')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const sandbox = require('./sandbox.cjs')

// 引导脚本的声明单独打包，纯原生构建不带 SQLite WASM 及其加载脚本。
test('runtimeKeepsSourceNoticesOutsideScripts', () => {
  const assets = join(__dirname, '../../build/javascript-test/javascript/runtime')
  const notice = readFileSync(join(assets, 'NOTICE.txt'), 'utf8')
  const script = readFileSync(join(assets, 'bootstrap.js'), 'utf8')
  const license = 'ieee754. BSD-3-Clause License'
  assert.ok(notice.includes(license))
  assert.ok(!script.includes(license))
  assert.doesNotMatch(script, /Bundled license information|\.LEGAL\.txt/)
  for (const file of ['sqlite3.js', 'sqlite3.wasm']) assert.ok(!existsSync(join(assets, file)))
})

// 内置入口声明目标 Node 的模块版本，先核对所有转换函数源码，再核对独立依赖的许可版本。
test('punycodeBuiltinKeepsNodeMetadataAndActualPackageLicense', async t => {
  const reference = require('node:punycode')
  const installed = require('punycode/')
  const version = require('punycode/package.json').version
  assert.equal(installed.version, version)
  for (const key of ['decode', 'encode', 'toASCII', 'toUnicode', 'ucs2.decode', 'ucs2.encode']) {
    const find = api => key.split('.').reduce((current, name) => current[name], api)
    assert.equal(Function.prototype.toString.call(find(installed)), Function.prototype.toString.call(find(reference)), key)
  }
  const notice = readFileSync(join(__dirname, '../../build/javascript-test/javascript/runtime/NOTICE.txt'), 'utf8')
  assert.ok(notice.includes('punycode@' + version))
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run("return require('node:punycode').version", true), reference.version)
})
