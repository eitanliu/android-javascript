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
  // 多条路径指向同一个绑定时仍有唯一导出。不同绑定即使值相同也保持歧义。
  'loader/origin.mjs': 'let a = 1; export { a as left, a as right }; export function bump() { a++ }',
  'loader/random.mjs': `
    import { randomBytes } from 'node:crypto'
    export function bytes(n = 32) { return randomBytes(n) }
    export const token = n => randomBytes(n).toString('hex')
  `,
  'loader/large-random.mjs': "import { bytes } from './random.mjs'; export const size = bytes(131072).length",
  // 压缩脚本在关键字后紧接括号。转换回调后仍须分开关键字和新标识符。
  'loader/compact.mjs': 'export function read(){return(async()=>41)().then(v=>v+1)}',
  'loader/path-a.mjs': "export { left as shared } from './origin.mjs'; export * as ns from './origin.mjs'",
  'loader/path-b.mjs': "import * as ns from './origin.mjs'; import { right } from './origin.mjs'; export { right as shared, ns }",
  'loader/diamond.mjs': "export * from './path-a.mjs'; export * from './path-b.mjs'",
  'loader/explicit-star.mjs': "export * from './one.mjs'; export * from './two.mjs'; export const shared = 3",
  // 环内可调用尚未执行正文的函数。函数可见时，后续模块中的词法变量仍处于暂时性死区。
  ...Object.fromEntries(['sync', 'async'].flatMap(kind => [
    ['loader/' + kind + '/root.mjs', `
      export * from '../diamond.mjs'
      export { result } from './cycle.mjs'
      import { read, late } from './tail.mjs'
      export function take() { return read() }
      export function early() { return late }
      globalThis.linkOrder.push('root')
    `],
    ['loader/' + kind + '/cycle.mjs', `
      import { take, early, shared } from './root.mjs'
      globalThis.linkOrder.push('cycle')
      let error
      try { early() } catch (e) { error = e.name }
      export const result = [take(), error, shared]
    `],
    ['loader/' + kind + '/tail.mjs', `
      globalThis.linkOrder.push('tail')
      export function read() { return 42 }
      export const late = 7
    `],
  ])),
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
      const random = await import('./random.mjs')
      const invoke = Function('fn', 'size', 'return fn(size)')
      assert.equal(invoke(random.bytes).length, 32)
      assert.match(invoke(random.token, 8), /^[a-f0-9]{16}$/)
      assert.equal((await import('./large-random.mjs')).size, 131072)
      assert.equal(await (await import('./compact.mjs')).read(), 42)
      const diamond = require('./diamond.mjs')
      assert.equal(diamond.shared, 1)
      assert.equal('ns' in diamond, false)
      const origin = await import('./origin.mjs')
      assert.equal(require('./path-a.mjs').ns, origin)
      assert.equal(require('./path-b.mjs').ns, origin)
      origin.bump()
      assert.equal(diamond.shared, 2)
      assert.equal((await import('./explicit-star.mjs')).shared, 3)
      for (const mode of ['sync', 'async']) {
        globalThis.linkOrder = []
        const root = mode === 'sync' ? require('./sync/root.mjs') : await import('./async/root.mjs')
        assert.deepStrictEqual(root.result, [42, 'ReferenceError', 2])
        assert.equal(root.early(), 7)
        assert.deepStrictEqual(globalThis.linkOrder, ['cycle', 'tail', 'root'])
        delete globalThis.linkOrder
      }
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
