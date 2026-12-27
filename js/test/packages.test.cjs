const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const sandbox = require('./sandbox.cjs')
const workspace = require('./audit/workspace.cjs')
const readRelease = require('./audit/release.cjs')

// 直接求值和 ESM 入口都不创建 CommonJS 主模块，默认的运行库身份也不因导入 node:process 改变。
test('sessionEntryAndReleaseIdentity', async t => {
  for (const memoryFileSystem of [false, true]) {
    const run = await sandbox({
      'plain.mjs': "import process from 'node:process'; export const main = typeof process.mainModule",
      'start.cjs': 'module.exports = require.main === module && process.mainModule === module',
    }, {}, { memoryFileSystem })
    t.after(run.close)
    assert.deepEqual(JSON.parse(await run(`
      const ns = await import('node:process')
      const d = Object.getOwnPropertyDescriptor(require, 'main')
      ;[ns.default === process, ns.release === process.release, ns.versions === process.versions,
        Object.keys(ns.release), ns.release.name, ns.version, process.platform, typeof process.mainModule,
        typeof require.main, d.enumerable, d.writable, d.configurable]
    `, true)), [true, true, true, ['name'], 'android-javascript', '', 'android', 'undefined', 'undefined', true, true, true])
    assert.equal(await run("require('node:module').runMain('plain.mjs')"), '{"main":"undefined"}')
    assert.equal(await run('typeof process.mainModule'), 'undefined')
    assert.equal(await run("require('node:module').runMain('start.cjs')"), 'true')
    assert.equal(await run('require.main === process.mainModule && require.main.loaded'), 'true')
  }
})

// 公开属性可删除或由脚本自建，但默认警告输出只受启动时的选项控制。
test('sessionWarningStartupFlag', async t => {
  for (const noProcessWarnings of [false, true]) {
    const run = await sandbox({}, {}, { noProcessWarnings })
    t.after(run.close)
    const result = await run(`
      const messages = []
      const own = Object.hasOwn(process, 'noProcessWarnings')
      const args = process.execArgv.slice()
      const prior = console.warn
      try {
        console.warn = message => messages.push(message)
        if (own) delete process.noProcessWarnings
        else process.noProcessWarnings = true
        process.emitWarning('warning probe')
        await new Promise(done => setImmediate(done))
      } finally {
        console.warn = prior
      }
      ;[own, args, messages]
    `, true)
    assert.deepEqual(JSON.parse(result), noProcessWarnings
      ? [true, ['--no-warnings'], []]
      : [false, [], ['Warning: warning probe']])
  }
})

// 同时打开默认和兼容会话。npm 依赖可读目标版本，修改一个会话的可配置属性不影响另一个会话。
test('nodeReleaseMetadata', async t => {
  const sources = { 'node_modules/runtime-info/index.js': 'module.exports = ' + readRelease }
  const local = { version: '', versions: {}, release: { name: 'android-javascript' } }
  for (const memoryFileSystem of [false, true]) {
    const standard = await sandbox(sources, {}, { memoryFileSystem })
    t.after(standard.close)
    const compat = await sandbox(sources, {}, { memoryFileSystem, useNodeReleaseMetadata: true })
    t.after(compat.close)
    const script = "require('runtime-info')(true)"
    assert.deepEqual(JSON.parse(await standard(script)), local)
    assert.deepEqual(JSON.parse(await compat(script)), readRelease())
    await compat("Object.defineProperty(process.release, 'name', { value: 'local' })")
    assert.deepEqual(JSON.parse(await standard(script)), local)
  }
})

// 同名模块的 JavaScript 回退、扩展路径解析和失败缓存与禁用扩展的原生进程一致。
test('nativeAddonResolution', async t => {
  const sources = {
    'entry.cjs': fs.readFileSync(path.join(__dirname, 'audit/addon.cjs'), 'utf8'),
    'fallback.js': 'module.exports = 42',
  }
  const nativeAddons = ['binding.node', 'node_modules/native-package/index.node']
  for (const memoryFileSystem of [false, true]) {
    const run = await sandbox(sources, {}, { memoryFileSystem, nativeAddons })
    t.after(run.close)
    assert.equal(await run("require('./entry.cjs')()"), 'ok')
  }
})

// 两种模式下的工作区包都按真实模块位置解析依赖和源码栈。
test('linkedWorkspace', async t => {
  for (const memoryFileSystem of [false, true]) {
    const run = await sandbox(workspace.sources, {}, { memoryFileSystem, moduleLinks: workspace.links })
    t.after(run.close)
    assert.equal(await run("require('.')"), 'ok')
  }
})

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
  await assert.rejects(run("require('node:unknown')"), {
    code: 'ERR_UNKNOWN_BUILTIN_MODULE', message: 'No such built-in module: node:unknown',
  })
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
  await assert.rejects(run("require('./entry')"), { code: 'MODULE_NOT_FOUND' })
  assert.equal(await run("require('./entry.cjs').default"), '60000')
})

// 预打包只将许可注释移到旁边的文本文件，保留内容像注释的字符串。
test('bundleExternalizesLicenseComments', t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'bundle-license-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'input.js')
  const out = path.join(dir, 'output.cjs')
  const literal = '/*! @license string value */'
  fs.writeFileSync(entry, `/*! @license source notice */\nmodule.exports = ${JSON.stringify(literal)}`)
  execFileSync(process.execPath, ['bundle.mjs', entry, out])
  assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /source notice|\.LEGAL\.txt/)
  assert.match(fs.readFileSync(out + '.LEGAL.txt', 'utf8'), /@license source notice/)
  assert.equal(require(out), literal)
})

// 验证 require.main、父子关系、缓存与基于文件地址的 createRequire。
test('moduleMetadata', async () => {
  const run = await sandbox({
    'src/start.cjs': `
      const api = require('node:module')
      const from = api.createRequire('file:///src/a.mjs')
      const first = require('./other')
      const key = from.resolve('./other')
      const cached = require.cache[key]
      delete require.cache[key]
      module.exports = [require.main === module, process.mainModule === module, module.id, module.filename, process.argv[1],
        cached.parent === module, module.children.includes(cached), first, from('./other'),
        api.isBuiltin('node:path'), api.isBuiltin('path'), api.builtinModules.includes('fs')]
    `,
    'src/other.js': 'globalThis.count ??= 0; module.exports = ++globalThis.count',
  })
  assert.deepEqual(JSON.parse(await run("require('module').runMain('./src/start.cjs')")),
    [true, true, '.', '/src/start.cjs', '/src/start.cjs', true, true, 1, 2, true, true, true])
  assert.equal(await run("require.resolve.paths('path')"), 'null')
  await assert.rejects(run("require('node:module').createRequire('relative')"), { code: 'ERR_INVALID_ARG_VALUE' })
  await assert.rejects(run("require('missing')"), { code: 'MODULE_NOT_FOUND' })
})

// 包内 imports、条件导出和包自引用以最近的包边界为准。
test('packageImportsAndSelfReference', async () => {
  const run = await sandbox({
    'package.json': JSON.stringify({
      name: 'app', main: 'lib/main.js',
      imports: { '#values/*': './data/*.json', '#p': 'node:path' },
      exports: { './api': { require: './lib/api.cjs' } },
    }),
    'lib/main.js': "module.exports = require('app/api')",
    'lib/api.cjs': "module.exports = require('#p').join('value', require('#values/a').key)",
    'data/a.json': '{"key":"42"}',
  })
  assert.equal(await run("require('.')"), 'value/42')
  await assert.rejects(run("require('#notfound')"), { code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED' })
  await assert.rejects(run("require('app/private')"), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
})

// 同一包根据加载方式分别匹配 import 与 require，复用已完成的 ESM 命名空间。
test('dualPackage', async () => {
  const run = await sandbox({
    'node_modules/dual/package.json': JSON.stringify({
      type: 'module', exports: { import: './index.js', require: './index.cjs' },
    }),
    'node_modules/dual/index.js': `
      export { answer } from './helper.mjs'
      export * from './more.js'
      globalThis.loaded = (globalThis.loaded || 0) + 1
      export default (await Promise.resolve(41))
    `,
    'node_modules/dual/helper.mjs': 'export const answer = 42',
    'node_modules/dual/more.js': 'export function sum(a, b) { return a + b }',
    'node_modules/dual/index.cjs': 'module.exports = "commonjs"',
    'lib/app.cjs': "module.exports = import('dual').then(value => value.answer)",
    'entry.mjs': "import value, {sum} from 'dual'; export default sum(value, 1)",
  })
  assert.equal(await run("require('dual')"), 'commonjs')
  assert.equal(await run("require('./lib/app.cjs')"), '42')
  assert.equal(await run(`
    import value, { answer, sum as add } from 'dual'
    const module = await import('dual')
    ;[value, answer, add(19, 23), module.answer, loaded]
  `, true), '[41,42,42,42,1]')
  assert.equal(await run("require('module').runMain('entry.mjs')"), '{"default":42}')
  await assert.rejects(run("require('./entry.mjs')"), { code: 'ERR_REQUIRE_ASYNC_MODULE' })
})

// 复用原生用例验证 require 同步 ESM、命名空间缓存和依赖图内的顶层等待。
for (const memoryFileSystem of [false, true]) {
  test('requireSynchronousModules' + (memoryFileSystem ? ' memory' : ''), async t => {
    const run = await sandbox(require('./audit/module-sync.cjs'), {}, { memoryFileSystem })
    t.after(run.close)
    assert.equal(await run("require('./loader/check.cjs')()"), 'ok')
    assert.equal(await run("import { value, advance } from './loader/counter.mjs'; advance(); value", true), '4')
  })
}

// 静态循环完成链接，动态自等待与缺失依赖及时报错，不能遗留卡住的求值。
test('esmErrors', async () => {
  const run = await sandbox({
    'a.mjs': "import './b.mjs'",
    'b.mjs': "import './a.mjs'",
    'waiting.mjs': "await import('./waiting.mjs')",
  })
  assert.equal(await run("import('./a.mjs')", true), '{}')
  await assert.rejects(run("import('./waiting.mjs')", true), /Cyclic ESM/)
  await assert.rejects(run("import './missing.js'", true), { code: 'ERR_MODULE_NOT_FOUND' })
  await assert.rejects(run("import { missing } from 'node:path'", true), /Missing export/)
  assert.equal(await run("const note = 'import(1)'\nnote", true), 'import(1)')
  assert.equal(await run("const note = 'import(1)'\nthis === globalThis", true), 'true')
})

// 同一项目混用真实 CommonJS、ES 模块及动态导入，验证包依赖树与入口执行。
test('realNpmProject', async () => {
  const { projectFiles } = await import('./npm-project.mjs')
  const { modules } = await projectFiles()
  const run = await sandbox(modules)
  const result = JSON.parse(await run("require('module').runMain()"))
  assert.deepEqual(result, {
    time: '1970-01-02',
    sum: 42,
    groups: { 0: [2], 1: [1, 3] },
    match: true,
    duration: 7200000,
  })
})

// 内存卷只存在于当前会话。通过 fs 创建或改写模块后，可按缓存规则重新加载。
test('memoryFiles', async t => {
  const run = await sandbox({ 'lib/a.js': 'module.exports = 40' }, {}, { memoryFileSystem: true })
  t.after(run.close)
  assert.equal(await run(`
    const fs = require('node:fs')
    const original = require('./lib/a')
    fs.writeFileSync('/lib/a.js', 'module.exports = 42')
    const cached = require('./lib/a')
    delete require.cache[require.resolve('./lib/a')]
    await fs.promises.mkdir('/new')
    await fs.promises.writeFile('/new/index.json', '{"value":2}')
    ;[original, cached, require('./lib/a'), require('./new').value]
  `, true), '[40,40,42,2]')
  const other = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(other.close)
  assert.equal(await other("require('fs').existsSync('/lib/a.js')"), 'false')
})

// 同一依赖的导出被反复引用时，共享叶子模块的分析次数不随依赖路径数量增加。
test('sharedMemoryModuleAnalysis', async t => {
  const sources = {
    'level0.mjs': "import { randomBytes } from 'node:crypto'; export const value = randomBytes(1).length",
  }
  for (let level = 1; level <= 7; level++) {
    sources['level' + level + '.mjs'] = `
      import { value as a } from './level${level - 1}.mjs'
      import { value as b } from './level${level - 1}.mjs'
      export const value = a + b
    `
  }
  const run = await sandbox(sources, {}, { memoryFileSystem: true })
  t.after(run.close)
  await run(`
    const fs = require('node:fs')
    const read = fs.readFileSync
    globalThis.counts = {}
    fs.readFileSync = function (file, ...args) {
      counts[file] = (counts[file] ?? 0) + 1
      return read.call(this, file, ...args)
    }
  `, true)
  assert.equal(await run("import { value } from './level7.mjs'; value", true), '128')
  const counts = JSON.parse(await run('counts'))
  assert.ok(counts['/level7.mjs'] > 0)
  assert.ok(counts['/level0.mjs'] <= counts['/level7.mjs'])
})

// 内存卷改写文件、替换包入口或修复未成功加载的模块后，后续加载使用新源码。
test('invalidateMemoryModuleAnalysis', async t => {
  const run = await sandbox({
    'node_modules/demo/package.json': '{"main":"first.cjs"}',
    'node_modules/demo/first.cjs': "module.exports = require('node:crypto').randomBytes(3).length",
    'node_modules/demo/second.cjs': 'module.exports = 7',
    'waiting.mjs': 'export default await Promise.resolve(42)',
  }, {}, { memoryFileSystem: true })
  t.after(run.close)
  assert.equal(await run("require('demo')", true), '3')
  await run(`
    const fs = require('node:fs')
    const key = require.resolve('demo')
    fs.writeFileSync(key, 'module.exports = 42')
    require('node:assert/strict').equal(require('demo'), 3)
    delete require.cache[key]
  `, true)
  assert.equal(await run("require('demo')", true), '42')
  await run(`
    const fs = require('node:fs/promises')
    await fs.writeFile('/next.json', '{"main":"second.cjs"}')
    await fs.rename('/next.json', '/node_modules/demo/package.json')
  `, true)
  assert.equal(await run("require('demo')", true), '7')
  await assert.rejects(run("require('./waiting.mjs')", true), { code: 'ERR_REQUIRE_ASYNC_MODULE' })
  await run("require('node:fs').writeFileSync('/waiting.mjs', 'export default 19')", true)
  assert.equal(await run("require('./waiting.mjs').default", true), '19')
})

// 虚拟卷按数据块和独立 inode 计数，硬链接共享占用，最后一个链接删除后归还空间。
test('memoryVolumeAccounting', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true, heapBytes: 64 * 1024 * 1024 })
  t.after(run.close)
  assert.equal(await run(`
    const fs = require('fs')
    const initial = fs.statfsSync('/')
    fs.writeFileSync('/data', Buffer.alloc(initial.bsize + 1))
    fs.linkSync('/data', '/second')
    const used = await fs.promises.statfs('/second')
    fs.unlinkSync('/data')
    fs.truncateSync('/second', 1)
    const short = fs.statfsSync('/')
    fs.unlinkSync('/second')
    const final = fs.statfsSync('/')
    ;[initial.blocks * initial.frsize, initial.bfree - used.bfree, initial.ffree - used.ffree,
      initial.bfree - short.bfree, initial.bfree - final.bfree, initial.ffree - final.ffree]
  `, true), '[67108864,2,1,1,0,0]')
})
