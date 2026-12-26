const assert = require('node:assert/strict')
const { registerHooks } = require('node:module')
const options = { with: { type: 'json' } }
const data = 'data:application/json;charset=utf-8,' + encodeURIComponent('{"title":"中文 + ? #","n":42,"__proto__":3}')
const javascript = source => 'data:text/javascript,' + encodeURIComponent(source)
const before = Object.keys(require.cache)

// 不带类型的失败不能污染有类型的模块，动态、静态与重导出对同一 URL 共享 JSON 值。
await assert.rejects(import(data), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
const [one, two] = await Promise.all([import(data, options), import(new URL(data), options)])
assert.equal(one, two)
assert.deepEqual(Object.keys(one), ['default'])
assert.equal(one.default.title, '中文 + ? #')
assert.equal(Object.getPrototypeOf(one.default), Object.prototype)
assert.equal(Object.hasOwn(one.default, '__proto__'), true)
assert.equal(one.default.__proto__, 3)
const specifier = JSON.stringify(data)
const direct = await import(javascript('import item from ' + specifier + ' with { type: "json" }; export default item'))
const indirect = await import(javascript('export { default as value } from ' + specifier + ' with { type: "json" }'))
assert.equal(direct.default, one.default)
assert.equal(indirect.value, one.default)
one.default.n++
assert.equal((await import(data, options)).default.n, 43)
assert.equal((await import(data + '#fresh', options)).default.n, 42)
assert.deepEqual(Object.keys(require.cache), before)

// 百分号按字节解码，再处理 Base64、UTF-8 和 BOM。查询字符属于数据，片段只参与缓存标识。
const encoded = encodeURIComponent(Buffer.from('\uFEFF["示例",true]').toString('base64'))
assert.deepEqual((await import('data:application/json;base64,' + encoded, options)).default, ['示例', true])
assert.equal((await import('data:application/json,%22x?y+z%22#id', options)).default, 'x?y+z')
assert.equal((await import('data:application/json,%22%FF%22', options)).default, '\uFFFD')
assert.equal((await import('data:application/json,null', options)).default, null)
await assert.rejects(import('data:application/json,invalid', options), error =>
  error instanceof SyntaxError && error.message.startsWith('data:application/json,invalid: '))
await assert.rejects(import(data), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
await assert.rejects(import(data, { with: { type: 'text' } }), { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' })
await assert.rejects(import(data, { with: { type: 7 } }), TypeError)
await assert.rejects(import(data, { with: null }), TypeError)
await assert.rejects(import('data:application/json,123', { with: { type: 'json', extra: 'x' } }), {
  code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED',
})
await assert.rejects(import(javascript('export default 1'), options), { code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' })
await assert.rejects(import(javascript('import value from ' + specifier)), { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' })
await assert.rejects(import('data:application/problem+json,42', options), { code: 'ERR_UNKNOWN_MODULE_FORMAT' })
await assert.rejects(import(javascript('import "./relative.json" with { type: "json" }')), {
  code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST',
})

// 同步钩子能看到 attributes 和原始字节。解析可重复，成功加载只执行一次。
const hooked = 'data:application/json,7'
const visits = []
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === hooked) visits.push(['resolve', context.importAttributes.type])
    return next(name, context)
  },
  load(url, context, next) {
    const loaded = next(url, context)
    if (url !== hooked) return loaded
    visits.push(['load', context.importAttributes.type, loaded.format, Buffer.isBuffer(loaded.source)])
    return { ...loaded, source: '8' }
  },
})
try {
  assert.equal((await import(hooked, options)).default, 8)
  assert.equal((await import(hooked, options)).default, 8)
  assert.deepEqual(visits, [['resolve', 'json'], ['load', 'json', 'json', true], ['resolve', 'json']])
} finally {
  hooks.deregister()
}
'ok'
