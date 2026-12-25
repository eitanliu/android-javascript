const assert = require('node:assert/strict')
const source = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
let optionsRead = 0
const original = await WebAssembly.compile(source, {
  get builtins() {
    optionsRead++
    return ['js-string']
  },
})
assert.equal(optionsRead, 1)
const [a, b] = structuredClone([original, original])
assert.equal(a, b)
assert.notEqual(a, original)
assert.equal(a.constructor, WebAssembly.Module)
assert.deepEqual(WebAssembly.Module.imports(a), [])
assert.throws(() => structuredClone(a, { transfer: [a] }), { name: 'DataCloneError' })
await assert.rejects(WebAssembly.compileStreaming({}), { code: 'ERR_INVALID_ARG_TYPE' })
await assert.rejects(WebAssembly.compileStreaming(new Response(source)), { code: 'ERR_WEBASSEMBLY_RESPONSE' })
const response = new Response(source, { headers: { 'Content-Type': 'application/wasm' } })
assert.ok((await WebAssembly.instantiateStreaming(response)).instance instanceof WebAssembly.Instance)
await assert.rejects(WebAssembly.compileStreaming(response), { code: 'ERR_WEBASSEMBLY_RESPONSE' })
await assert.rejects(WebAssembly.compile(Uint8Array.of(0)), { name: 'CompileError' })
assert.throws(() => new WebAssembly.Module(Uint8Array.of(0)), { name: 'CompileError' })
'ok'
