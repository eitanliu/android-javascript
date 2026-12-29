const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const sandbox = require('./sandbox.cjs')

// 引导脚本和 SQLite 的源码声明进入同一份许可文件，脚本中也不插入许可链接。
test('runtimeKeepsSourceNoticesOutsideScripts', () => {
  const assets = join(__dirname, '../../build/javascript-test/javascript/runtime')
  const notice = readFileSync(join(assets, 'NOTICE.txt'), 'utf8')
  for (const [file, license] of [
    ['bootstrap.js', 'ieee754. BSD-3-Clause License'],
    ['sqlite3.js', 'LICENSE for the sqlite3 WebAssembly/JavaScript APIs'],
  ]) {
    const script = readFileSync(join(assets, file), 'utf8')
    assert.ok(notice.includes(license), file)
    assert.ok(!script.includes(license), file)
    assert.doesNotMatch(script, /Bundled license information|\.LEGAL\.txt/)
  }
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
