const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire, findPackageJSON, registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')
const root = fs.realpathSync(fs.mkdtempSync('typescript-'))
const file = name => path.join(root, name)
const load = createRequire(file('entry.cjs'))
const loadES = name => import(pathToFileURL(file(name)).href)
function write(name, source) {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true })
  fs.writeFileSync(file(name), source)
}

try {
  // 未声明包类型时按擦除后的语法判定。类型导入不应加载不存在的文件。
  write('package.json', '{}')
  write('base.ts', 'const value: number = 21; module.exports = { value }')
  write('math.ts', `
    import type { Missing } from './absent.ts'
    import base from './base.ts'
    export const twice = <T extends number>(number: T): number => number * 2
    export const answer = twice(base.value) satisfies number
  `)
  write('nested/main.mts', "export { answer as default } from '../math.ts'")
  assert.equal(findPackageJSON('./nested/main.mts', file('entry.cjs')), file('package.json'))
  assert.equal(load('./base.ts').value, 21)
  assert.equal((await loadES('base.ts')).default, load('./base.ts'))
  assert.equal(load('./math.ts').answer, 42)
  assert.equal((await loadES('math.ts')).twice, load('./math.ts').twice)
  assert.equal(load('./nested/main.mts').default, 42)
  assert.equal((await loadES('nested/main.mts')).default, 42)
  assert.equal(load.resolve('./nested/../math.ts'), file('math.ts'))
  assert.throws(() => load('./math'), { code: 'MODULE_NOT_FOUND' })
  assert.throws(() => load('./math.js'), { code: 'MODULE_NOT_FOUND' })
  assert.throws(() => load('./nested/main'), { code: 'MODULE_NOT_FOUND' })
  write('wrong.mts', "export { answer } from './math.js'")
  await assert.rejects(loadES('wrong.mts'), { code: 'ERR_MODULE_NOT_FOUND' })
  write('no-extension.mts', "import './math'")
  await assert.rejects(loadES('no-extension.mts'), { code: 'ERR_MODULE_NOT_FOUND' })

  // 显式扩展名优先于目录的 package.json 类型。
  write('esm/package.json', '{"type":"module"}')
  write('esm/force.cts', 'module.exports = 9 as number')
  write('esm/info.ts', 'export default import.meta.url')
  assert.equal(findPackageJSON(pathToFileURL(file('esm/info.ts'))), file('esm/package.json'))
  write('common/package.json', '{"type":"commonjs"}')
  write('common/force.mts', 'export const result: number = 3')
  write('common/value.ts', 'module.exports = 7 as const')
  assert.equal(load('./esm/force.cts'), 9)
  assert.equal((await loadES('esm/force.cts')).default, 9)
  assert.equal((await loadES('esm/info.ts')).default, pathToFileURL(file('esm/info.ts')).href)
  assert.equal(load('./common/force.mts').result, 3)
  assert.equal(load('./common/value.ts'), 7)
  write('declarations.d.ts', 'export interface Item { value: number }; declare const data: Item')
  write('runtime.d.ts', 'module.exports = 17 as number')
  assert.deepEqual(load('./declarations.d.ts'), {})
  assert.equal(load('./runtime.d.ts'), 17)

  // 按真实路径判定依赖目录。resolve 可定位文件，实际加载时才拒绝在依赖目录内擦除。
  const denied = { code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING' }
  write('node_modules/demo/package.json', '{"main":"index.ts"}')
  assert.equal(findPackageJSON('demo', file('entry.cjs')), file('node_modules/demo/package.json'))
  for (const extension of ['ts', 'cts', 'mts', 'd.ts']) {
    const name = 'node_modules/demo/index.' + extension
    write(name, 'const value: number = 42;')
    assert.equal(load.resolve('./' + name), file(name))
    assert.throws(() => load('./' + name), denied)
    await assert.rejects(loadES(name), denied)
  }
  assert.throws(() => load('demo'), denied)
  write('workspace/index.ts', 'module.exports = 41 as const')
  write('workspace/package.json', '{"main":"index.ts"}')
  fs.symlinkSync(file('workspace'), file('node_modules/linked'), 'dir')
  assert.equal(load('linked'), 41)
  assert.equal(load.resolve('linked'), file('workspace/index.ts'))

  write('retry.cts', 'enum Color { Blue }')
  assert.throws(() => load('./retry.cts'), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
  assert.equal(load.cache[file('retry.cts')], undefined)
  write('retry.cts', 'module.exports = 42 as number')
  assert.equal(load('./retry.cts'), 42)
  write('retry.cts', 'module.exports = 43 as number')
  assert.equal(load('./retry.cts'), 42)
  delete load.cache[file('retry.cts')]
  assert.equal(load('./retry.cts'), 43)
  for (const [name, code] of [['cached.ts', 'module.exports = 1 as number'], ['cached-esm.ts', 'export const x: number = 1']]) {
    write(name, code)
    const original = load('./' + name)
    write(name, 'enum Invalid { Item }')
    assert.equal(load('./' + name), original)
    delete load.cache[file(name)]
    assert.throws(() => load('./' + name), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
  }
  write('invalid.ts', 'const value: = 1')
  assert.throws(() => load('./invalid.ts'), { code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' })
  write('wait.mts', 'export const n: number = await Promise.resolve(1)')
  assert.throws(() => load('./wait.mts'), { code: 'ERR_REQUIRE_ASYNC_MODULE' })

  // 传递给同步加载钩子的是原始类型源码，改写后再擦除。
  write('hook.cts', 'const n: number = 41; module.exports = n')
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (!url.endsWith('/hook.cts')) return result
      assert.equal(context.format, 'commonjs-typescript')
      const source = result.source.toString()
      assert.ok(source.includes('n: number'))
      return { ...result, source: source.replace('41', '42') }
    },
  })
  try {
    assert.equal(load('./hook.cts'), 42)
  } finally {
    hook.deregister()
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
