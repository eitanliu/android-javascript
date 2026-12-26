const assert = require('node:assert/strict')
const { run } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')

// 只在给定目录中发现测试，按相对路径排序。与 node_modules 同名的子目录也必须排除。
const root = fs.mkdtempSync('discovery-')
try {
  const cwd = path.resolve(root, 'cases')
  function put(name, text) {
    const file = path.join(cwd, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const names = ['a.test.cjs', 'deep/b_test.cts', 'nested/test/d.mjs', 'test-e.mts', 'test.js', 'z-test.ts']
  put('helper.cjs', 'globalThis.loadedDiscoveryHelper = (globalThis.loadedDiscoveryHelper || 0) + 1')
  for (const name of names) {
    const helper = path.relative(path.dirname(name), 'helper.cjs')
    const specifier = helper.startsWith('.') ? helper : './' + helper
    const header = /\.m[jt]s$/.test(name)
      ? "import { test } from 'node:test'; import '" + specifier + "'; await Promise.resolve()"
      : "const { test } = require('node:test'); require('" + specifier + "')"
    const source = /ts$/.test(name) ? 'const n: number = 42' : 'const n = 42'
    put(name, [header, source, 'test(' + JSON.stringify(name) + ', t => t.assert.equal(n, 42))'].join('\n'))
  }
  for (const name of ['../outside.test.js', 'other.spec.js', 'tests/helper.cjs', 'test/a.json',
    'node_modules/a.test.cjs', 'sub/node_modules/test/x.js', '.hidden/test.js', 'test/.private.js']) {
    put(name, "throw Error('unexpected discovery')")
  }
  const passed = []
  let summary
  for await (const { type, data } of run({ isolation: 'none', cwd })) {
    if (type === 'test:pass') passed.push(data.name)
    if (type === 'test:summary') summary = data
  }
  assert.deepEqual(passed, names)
  assert.equal(summary.success, true)
  assert.equal(summary.counts.tests, names.length)
  assert.equal(globalThis.loadedDiscoveryHelper, 1)
} finally {
  delete globalThis.loadedDiscoveryHelper
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
