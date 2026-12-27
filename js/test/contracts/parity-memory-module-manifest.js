const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { findPackageJSON: find, register } = require('node:module')
const { pathToFileURL } = require('node:url')

// 项目包名查找定位包根，文件 URL 查找最近的清单，目录末尾的斜杠决定从哪一级开始。
const root = fs.mkdtempSync('package-location-')
const file = name => path.resolve(root, name)
function put(name, source = '') {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true })
  fs.writeFileSync(file(name), source)
}
try {
  put('package.json', JSON.stringify({ name: 'fixture-self', exports: './src/entry.cjs' }))
  put('src/entry.cjs')
  put('src/child dir/package.json', '{}')
  put('src/child dir/index.js')
  put('src/deeper/node_modules/local/package.json', '{}')
  put('node_modules/@fixture/dep/package.json', JSON.stringify({ exports: './sub/index.js' }))
  put('node_modules/@fixture/dep/sub/package.json', '{}')
  put('node_modules/@fixture/dep/sub/index.js')
  put('node_modules/plain/index.js')
  put('node_modules/plain/sub.js', 'module.exports = 4')
  put('node_modules/plain/lib/index.js', 'module.exports = 5')
  put('src/resolve.mjs', 'export const resolve = name => import.meta.resolve(name); export const load = name => import(name)')
  const parent = pathToFileURL(file('src/entry.cjs'))
  // CommonJS 目录入口与后缀搜索独立于 ES 导入。只解析 URL 不会加载模块或要求目标已经存在。
  const local = require('node:module').createRequire(parent)
  const { resolve, load } = await import(pathToFileURL(file('src/resolve.mjs')).href)
  assert.equal(local.resolve('./child dir'), file('src/child dir/index.js'))
  assert.equal(local.resolve('plain/sub'), file('node_modules/plain/sub.js'))
  assert.equal(local.resolve('plain/lib'), file('node_modules/plain/lib/index.js'))
  assert.deepEqual(local.resolve.paths('./entry.cjs'), [file('src')])
  for (const name of ['./entry', './resolve', './entry.cjs/']) {
    assert.throws(() => local.resolve(name), { code: 'MODULE_NOT_FOUND' })
  }
  assert.equal(resolve('path'), 'node:path')
  assert.equal(resolve('node:no-such-builtin'), 'node:no-such-builtin')
  for (const name of ['./child dir', './child dir/', './missing.js', './entry']) {
    assert.equal(resolve(name), new URL(name, parent).href)
  }
  assert.equal(resolve('plain/sub'), pathToFileURL(file('node_modules/plain/sub')).href)
  for (const name of ['./child dir', './child dir/', 'plain/lib', './entry.cjs/']) {
    await assert.rejects(load(name), { code: 'ERR_UNSUPPORTED_DIR_IMPORT' })
  }
  for (const name of ['./missing.js', './child dir/index', 'plain/sub', 'absent-package']) {
    await assert.rejects(load(name), { code: 'ERR_MODULE_NOT_FOUND' })
  }
  assert.equal((await load('plain/sub.js')).default, 4)
  assert.equal(find('fixture-self', parent), file('package.json'))
  assert.equal(find('@fixture/dep/sub/index.js', parent.href), file('node_modules/@fixture/dep/package.json'))
  assert.equal(find(pathToFileURL(file('node_modules/@fixture/dep/sub/index.js'))),
    file('node_modules/@fixture/dep/sub/package.json'))
  assert.equal(find('plain', parent), file('node_modules/plain/package.json'))
  assert.equal(find('local', new URL('./deeper/', parent)), file('src/deeper/node_modules/local/package.json'))
  assert.equal(find('./child%20dir', parent), file('package.json'))
  assert.equal(find('./child%20dir/', parent), file('src/child dir/package.json'))
  assert.equal(find('./child%20dir/index.js?run=1#section', file('src/entry.cjs')), file('src/child dir/package.json'))

  assert.throws(() => find(), { code: 'ERR_MISSING_ARGS' })
  assert.throws(() => find(''), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' })
  assert.throws(() => find(Symbol('name')), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => find({ toString() { throw Error('bad') } }), { code: 'ERR_INVALID_ARG_TYPE' })
  for (const base of [null, {}, [], 0, false, Symbol('base')]) {
    assert.throws(() => find('', base), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  for (const name of ['@fixture', 'pkg%2Fbad', './child%2Findex.js', '.invalid']) {
    assert.throws(() => find(name, parent), { code: 'ERR_INVALID_MODULE_SPECIFIER' })
  }
  assert.throws(() => register(), { code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST' })
  assert.throws(() => register(Symbol('loader')), TypeError)
  assert.throws(() => register('./child%20dir', parent), { code: 'ERR_UNSUPPORTED_DIR_IMPORT' })
  assert.throws(() => register('./entry', { parentURL: parent }), { code: 'ERR_MODULE_NOT_FOUND' })
  assert.throws(() => register('./missing.mjs', parent, { transferList: 'x' }), { code: 'ERR_INVALID_ARG_TYPE' })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
