const assert = require('node:assert/strict')
const { register } = require('node:module')
const dataURL = source => 'data:text/javascript,' + encodeURIComponent(source)

// 首次克隆失败不能遗留已注册的钩子，后续注册仍可正常创建独立线程。
assert.throws(() => register(dataURL('export function initialize() {}'), {
  data: { notCloneable() {} },
}), { name: 'DataCloneError' })

register(dataURL(`
  import vm from 'node:vm'
  import { isMainThread } from 'node:worker_threads'
  const computed = vm.runInNewContext('left + 1', { left: 20 })
  let calls = 0
  export async function resolve(name, context, next) {
    if (name === 'only-import') return { url: 'demo:computed', format: 'module', shortCircuit: true }
    if (name === 'invalid-url') return { url: 'relative', shortCircuit: true }
    if (name === 'invalid-result') return 1
    if (name === 'primitive') throw 42
    if (name === 'exception') throw Object.assign(new RangeError('error detail'), { code: 'CUSTOM', detail: 17 })
    return next(name, context)
  }
  export async function load(url, context, next) {
    if (url !== 'demo:computed') return next(url, context)
    if (isMainThread) throw Error('expected a loader thread')
    const source = "import vm from 'node:vm'; export default vm.runInNewContext('n * 2', { n: " +
      computed + " }); export const calls = " + (++calls)
    return { format: 'module', shortCircuit: true, source }
  }
`))

// 同步 require 不等待异步解析。并发导入必须共享求值结果和同一个命名空间。
assert.throws(() => require('only-import'), { code: 'MODULE_NOT_FOUND' })
const results = await Promise.all(Array.from({ length: 6 }, () => import('only-import')))
assert.equal(results[0].default, 42)
assert.equal(results[0].calls, 1)
for (const result of results) assert.equal(result, results[0])
assert.throws(() => require('only-import'), { code: 'MODULE_NOT_FOUND' })
await assert.rejects(import('invalid-url'), { name: 'TypeError', code: 'ERR_INVALID_RETURN_PROPERTY_VALUE' })
await assert.rejects(import('invalid-result'), { name: 'TypeError', code: 'ERR_INVALID_RETURN_VALUE' })
await assert.rejects(import('exception'), { name: 'RangeError', code: 'CUSTOM', detail: 17 })
let thrown
try {
  await import('primitive')
} catch (value) {
  thrown = value
}
assert.equal(thrown, 42)
assert.equal(await import('only-import'), results[0])
'ok'
