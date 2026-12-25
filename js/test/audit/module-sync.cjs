// 同一组文件由原生 Node 临时项目、本机隔离上下文和 Android 项目加载器直接执行。
module.exports = {
  'node_modules/untyped/package.json': JSON.stringify({ module: 'index.js' }),
  'node_modules/untyped/index.js': "import { value } from './data.js'; export default value",
  'node_modules/untyped/data.js': 'export const value = 42',
  'node_modules/untyped/meta.js': "globalThis.metaName = import.meta.url.split('/').at(-1)",
  'node_modules/untyped/wait.js': 'await Promise.resolve(); globalThis.waited = true',
  'node_modules/untyped/shadow.js': 'const { x: require } = { x: 7 }; globalThis.shadowValue = require',
  'node_modules/untyped/common.js': "// export const value = 0\nmodule.exports = () => import('./data.js')",
  'node_modules/untyped/common.cjs': 'export const value = 1',
  'node_modules/explicit/package.json': JSON.stringify({ type: 'commonjs' }),
  'node_modules/explicit/index.js': 'export const value = 1',
  'node_modules/module-only/package.json': JSON.stringify({
    type: 'module', exports: { 'module-sync': './index.js', default: './fallback.cjs' },
  }),
  'node_modules/module-only/fallback.cjs': 'module.exports = "fallback"',
  'node_modules/module-only/index.js': `
    import data from './value.cjs'
    export { step, total } from './counter.mjs'
    export default data.value
    globalThis.moduleRuns = (globalThis.moduleRuns || 0) + 1
  `,
  'node_modules/module-only/value.cjs': 'module.exports = { value: 42 }',
  'node_modules/module-only/counter.mjs': 'export let total = 3; export function step() { total++ }',
  'loader/plain.mjs': 'export async function next() { return await Promise.resolve(42) }',
  'loader/marker.mjs': 'export const __esModule = false; export default 4',
  'loader/explicit.mjs': "export function pick() { return 17 }; export { pick as 'module.exports' }",
  'loader/counter.mjs': `
    export let value = 1
    export { value as default }
    export function advance() {
      value++
      return this
    }
  `,
  'loader/live.mjs': `
    export { current as named }
    import live, { value as current, advance } from './counter.mjs'
    export default current
    export const shadow = current => ({ current })
    export function snapshot() {
      const receiver = advance()
      return { current, live, unbound: receiver === undefined }
    }
    export function change() {
      const before = current
      advance()
      return [before, current]
    }
    export function assign() {
      current = 7
    }
  `,
  'loader/side.mjs': 'globalThis.sideRuns = (globalThis.sideRuns || 0) + 1',
  'loader/first.mjs': `
    import { other } from './second.mjs'
    export const tag = 'first'
    export function read() { return other() }
    export function greet() { return 'hello' }
  `,
  'loader/second.mjs': `
    import { tag, greet } from './first.mjs'
    const greeting = greet()
    export function other() { return greeting + ':' + tag }
  `,
  'loader/left.mjs': "import * as right from './right.mjs'; export function next() { return right }",
  'loader/right.mjs': "import * as left from './left.mjs'; export function next() { return left }",
  'loader/early.mjs': "import { x } from './late.mjs'; export const y = x",
  'loader/late.mjs': "import { y } from './early.mjs'; export const x = y",
  'loader/one.mjs': 'export const shared = 1; export const first = 1',
  'loader/two.mjs': 'export const shared = 1; export const second = 2',
  'loader/stars.mjs': "export * from './one.mjs'; export * from './two.mjs'",
  'loader/missing.mjs': "export { absent } from './one.mjs'",
  'loader/common.cjs': 'exports.answer = 42',
  'loader/builtins.mjs': `
    import fs, { readFile } from 'node:fs'
    import { lstat } from 'fs/promises'
    import * as namespace from 'node:fs'
    export const values = () => [fs.readFile, readFile, namespace.readFile, lstat, 'added' in namespace]
  `,
  'loader/info.json': '{"answer":42}',
  'loader/json.mjs': "import value from './info.json' with {type:'json'}; export const answer = value.answer",
  'loader/wait.mjs': "import './side.mjs'; export const value = await Promise.resolve(19)",
  'loader/indirect.mjs': "export { value } from './wait.mjs'",
  'loader/check.cjs': `
    const assert = require('node:assert/strict')
    module.exports = async () => {
      const fs = require('fs')
      const { syncBuiltinESMExports } = require('node:module')
      const { values } = await import('./builtins.mjs')
      const { readFile } = fs
      const { lstat } = fs.promises
      const replacement = () => 42
      try {
        fs.added = true
        fs.readFile = replacement
        fs.promises.lstat = replacement
        assert.deepStrictEqual(values(), [replacement, readFile, readFile, lstat, false])
        assert.equal(syncBuiltinESMExports(), undefined)
        assert.deepStrictEqual(values(), [replacement, replacement, replacement, replacement, false])
        delete fs.readFile
        syncBuiltinESMExports()
        assert.deepStrictEqual(values(), [undefined, undefined, undefined, replacement, false])
      } finally {
        fs.readFile = readFile
        fs.promises.lstat = lstat
        delete fs.added
        syncBuiltinESMExports()
      }
      assert.deepStrictEqual(values(), [readFile, readFile, readFile, lstat, false])
      assert.equal(process.features.require_module, true)
      assert.equal(require('untyped').default, 42)
      assert.equal((await import('untyped')).default, 42)
      assert.equal((await require('untyped/common.js')()).value, 42)
      require('untyped/meta.js')
      require('untyped/shadow.js')
      assert.equal(globalThis.metaName, 'meta.js')
      assert.equal(globalThis.shadowValue, 7)
      assert.throws(() => require('untyped/wait.js'), { code: 'ERR_REQUIRE_ASYNC_MODULE' })
      assert.equal(globalThis.waited, undefined)
      await import('untyped/wait.js')
      assert.equal(globalThis.waited, true)
      assert.throws(() => require('untyped/common.cjs'), SyntaxError)
      assert.throws(() => require('explicit'), SyntaxError)
      delete globalThis.metaName
      delete globalThis.shadowValue
      delete globalThis.waited
      const value = require('module-only')
      assert.equal(value.default, 42)
      assert.equal(value.__esModule, true)
      assert.equal(Object.getPrototypeOf(value), null)
      assert.equal(value[Symbol.toStringTag], 'Module')
      assert.deepStrictEqual(Object.keys(value), ['__esModule', 'default', 'step', 'total'])
      assert.equal(require('module-only'), value)
      const imported = await import('module-only')
      assert.equal(imported.__esModule, undefined)
      assert.equal(globalThis.moduleRuns, 1)
      value.step()
      assert.equal(value.total, 4)
      assert.equal(imported.total, 4)
      const plain = await import('./plain.mjs')
      assert.equal(require('./plain.mjs'), plain)
      assert.equal(await plain.next(), 42)
      const marker = require('./marker.mjs')
      assert.equal(marker, await import('./marker.mjs'))
      assert.equal(marker.__esModule, false)
      const pick = require('./explicit.mjs')
      assert.equal(pick(), 17)
      assert.equal(pick, (await import('./explicit.mjs')).pick)
      const live = require('./live.mjs')
      assert.equal(live.default, 1)
      assert.deepStrictEqual(live.snapshot(), { current: 2, live: 2, unbound: true })
      assert.equal(live.named, 2)
      assert.deepStrictEqual(live.change(), [2, 3])
      assert.equal(live.named, 3)
      assert.equal(live.default, 1)
      assert.deepStrictEqual(live.shadow('local'), { current: 'local' })
      assert.throws(live.assign, TypeError)
      const first = require('./first.mjs')
      assert.equal(first.read(), 'hello:first')
      assert.equal(first, await import('./first.mjs'))
      const [left, right] = await Promise.all([import('./left.mjs'), import('./right.mjs')])
      assert.equal(left.next(), right)
      assert.equal(right.next(), left)
      assert.throws(() => require('./early.mjs'), ReferenceError)
      assert.deepStrictEqual(Object.keys(require('./stars.mjs')), ['first', 'second'])
      assert.throws(() => require('./missing.mjs'), SyntaxError)
      const common = await import('./common.cjs')
      assert.equal(common['module.exports'], require('./common.cjs'))
      assert.equal(common.default, common['module.exports'])
      assert.equal(require('./json.mjs').answer, 42)
      const data = await import('./info.json', { with: { type: 'json' } })
      assert.deepStrictEqual(Object.keys(data), ['default'])
      assert.equal(data.default, require('./info.json'))
      await assert.rejects(import('./info.json'), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
      await assert.rejects(import('./info.json', { with: { type: 'xml' } }), { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' })
      await assert.rejects(import('./one.mjs', { with: { type: 'json' } }), { code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' })
      assert.throws(() => require('./indirect.mjs'), { code: 'ERR_REQUIRE_ASYNC_MODULE' })
      assert.equal(globalThis.sideRuns, undefined)
      assert.equal((await import('./indirect.mjs')).value, 19)
      assert.equal(globalThis.sideRuns, 1)
      assert.throws(() => require('./wait.mjs'), { code: 'ERR_REQUIRE_ASYNC_MODULE' })
      return 'ok'
    }
  `,
}
