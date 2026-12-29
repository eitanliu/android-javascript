const assert = require('node:assert/strict')
const Module = require('node:module')
const tty = require('tty')
const sea = require('node:sea')
assert.equal(Module.isBuiltin('node:sea'), true)
assert.equal(Module.isBuiltin('sea'), false)
assert.equal(Module.isBuiltin('node:test'), true)
assert.equal(Module.isBuiltin('test'), false)
assert.equal(Module.builtinModules.includes('node:path'), false)
assert.equal(Object.isFrozen(Module.builtinModules), true)
assert.equal(sea.isSea(), false)
assert.throws(() => sea.getAsset(null, 5), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => sea.getRawAsset('item'), { code: 'ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION' })
assert.equal((await import('node:sea')).getAsset, sea.getAsset)
// 同一进程的其他测试也可能在 nextTick 派发警告。只观察本次加载，并在下一轮检查结果。
let notice
function onWarning(warning) {
  if (warning.code === 'DEP0040') notice = warning
}
process.on('warning', onWarning)
try {
  const punycode = require('node:punycode')
  assert.equal(punycode.toASCII('日本語.example'), 'xn--wgv71a119e.example')
  assert.equal(punycode, require('punycode'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(notice?.code, 'DEP0040')
} finally {
  process.off('warning', onWarning)
}
assert.equal(tty.isatty(-1), false)
assert.throws(() => new tty.ReadStream(-1), { code: 'ERR_INVALID_FD' })
assert.throws(() => new tty.WriteStream(2147483647), { code: 'ERR_TTY_INIT_FAILED' })
for (const [env, depth] of [
  [{}, 1], [{ TERM: 'linux' }, 4], [{ TERM: 'xterm-256color' }, 8],
  [{ COLORTERM: 'truecolor' }, 24], [{ TERM: 'dumb', FORCE_COLOR: '2' }, 8],
]) {
  assert.equal(tty.WriteStream.prototype.getColorDepth(env), depth)
  assert.equal(tty.WriteStream.prototype.hasColors(256, env), depth >= 8)
}
assert.throws(() => tty.WriteStream.prototype.hasColors(1), { code: 'ERR_OUT_OF_RANGE' })
const previous = Module.getSourceMapsSupport()
try {
  Module.setSourceMapsSupport(true, { nodeModules: true })
  assert.equal(process.sourceMapsEnabled, true)
  assert.equal(Object.isFrozen(Module.getSourceMapsSupport()), true)
  assert.deepEqual({ ...Module.getSourceMapsSupport() }, {
    enabled: true, nodeModules: true, generatedCode: false,
  })
  assert.throws(() => Module.setSourceMapsSupport(true, { generatedCode: 1 }), { code: 'ERR_INVALID_ARG_TYPE' })
  const payload = { version: 3, sources: ['a.ts'], names: ['read'], mappings: 'EAAAA;;AACA' }
  const map = new Module.SourceMap(payload, { lineLengths: [6, 3, 4] })
  payload.sources[0] = 'changed'
  assert.equal(map.payload.sources[0], 'a.ts')
  assert.deepEqual(map.findEntry(0, 1), {})
  assert.deepEqual(map.findOrigin(2, 5), { name: 'read', fileName: 'a.ts', lineNumber: 2, columnNumber: 3 })
  assert.equal(map.findEntry(2, 1).originalLine, 1)
  assert.deepEqual(map.lineLengths, [6, 3, 4])
} finally {
  Module.setSourceMapsSupport(previous.enabled, previous)
}
'ok'
