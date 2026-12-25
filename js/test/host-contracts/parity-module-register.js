const assert = require('node:assert/strict')
const { Module, register, registerHooks } = require('node:module')
const script = source => 'data:text/javascript,' + encodeURIComponent(source)
const data = { value: 20 }
const first = script(`
  import { isMainThread, isInternalThread, parentPort } from 'node:worker_threads'
  let initialized
  export async function initialize(input) {
    await Promise.resolve()
    input.value++
    initialized = input.value
    globalThis.loaderMarker = 'isolated'
  }
  export async function resolve(specifier, context, nextResolve) {
    if (specifier === 'custom:test' || specifier === 'loader:third') {
      if (!context.conditions.includes('import')) throw Error('missing import condition')
      return { shortCircuit: true, url: specifier, format: 'module' }
    }
    if (specifier === 'custom:broken') return { url: 'custom:broken' }
    if (specifier === 'custom:error') throw Object.assign(new TypeError('hook failure'), { code: 'CUSTOM' })
    return nextResolve(specifier, context)
  }
  export async function load(url, context, nextLoad) {
    if (url === 'loader:third') {
      const source = "export function resolve(name, context, next) { return next(name === 'third' ? 'alias' : name, context) }"
      return { format: 'module', shortCircuit: true, source }
    }
    if (url !== 'custom:test') return nextLoad(url, context)
    const result = { initialized, isMainThread, isInternalThread, privatePort: parentPort === null }
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(result) }
  }
`)
assert.equal(Module.register, register)
assert.equal(Module.register(first, { data }), undefined)
data.value = 99
register(script(`
  export async function resolve(name, context, next) {
    return next(name === 'alias' ? 'custom:test' : name, context)
  }
  export async function load(url, context, next) {
    const result = await next(url, context)
    if (url !== 'custom:test') return result
    return { ...result, source: result.source + '; export const marker = ' + JSON.stringify(globalThis.loaderMarker) }
  }
`))
const [a, b] = await Promise.all([import('alias'), import('custom:test')])
assert.equal(a, b)
register('loader:third')
assert.equal(await import('third'), a)
assert.deepEqual(a.default, { initialized: 21, isMainThread: false, isInternalThread: true, privatePort: true })
assert.equal(a.marker, 'isolated')
assert.equal(globalThis.loaderMarker, undefined)
assert.equal(data.value, 99)
assert.equal((await import('node:path')).basename('/one/two'), 'two')
const nested = await import(script("import result from 'alias'; export default result.initialized * 2"))
assert.equal(nested.default, 42)
await assert.rejects(import('custom:broken'), { code: 'ERR_LOADER_CHAIN_INCOMPLETE' })
await assert.rejects(import('custom:error'), { name: 'TypeError', code: 'CUSTOM', message: 'hook failure' })

// 同步钩子仍能在调用会话中短路，注销后异步钩子继续使用原来的缓存和状态。
const sync = registerHooks({
  resolve(name, context, next) {
    if (name === 'local:one') return { url: name, format: 'module', shortCircuit: true }
    return next(name, context)
  },
  load(url, context, next) {
    if (url === 'local:one') return { source: 'export default 1', format: 'module', shortCircuit: true }
    return next(url, context)
  },
})
try {
  assert.equal((await import('local:one')).default, 1)
} finally {
  sync.deregister()
}
assert.equal(await import('alias'), a)
'ok'
