const assert = require('node:assert/strict')
const { stripTypeScriptTypes: transform } = require('node:module')
const options = { mode: 'transform' }

// 第一次实际调用也交付普通字符串。执行转换结果，核对枚举反查、命名空间、参数属性与类型断言。
const output = transform('const x: number = 42;', options)
assert.equal(typeof output, 'string')
assert.equal(output, 'const x = 42;\n')
const api = await import('node:module')
assert.equal(api.Module.stripTypeScriptTypes, transform)
const runtime = api.Module.stripTypeScriptTypes([
  'enum Mode { Off, On = 4, Next }',
  'enum 方向 { 左 = "left", 右 = "right" }',
  'namespace Box { export const width: number = 21 }',
  'class Sample { constructor(public readonly value: number) {} }',
  'const item = new Sample(<number>Box.width * 2);',
].join('\n'), options)
assert.deepEqual(new Function(runtime + '\nreturn [Mode.Off, Mode.Next, Mode[4], 方向.右, item.value]')(),
  [0, 5, 'On', 'right', 42])
assert.equal(transform('import x = require("thing"); export = x;', options),
  'const x = require("thing");\nmodule.exports = x;\n')

// 映射和 sourceURL 互斥。文件名参与原始映射，不能将剥离后的文本伪装成源码。
const input = 'const x: number = 42;'
assert.equal(transform(input, { ...options, sourceUrl: 'demo.ts' }), output + '\n\n//# sourceURL=demo.ts')
const mapped = transform(input, { ...options, sourceUrl: 'demo.ts', sourceMap: true })
const marker = output + '\n\n//# sourceMappingURL=data:application/json;base64,'
assert.ok(mapped.startsWith(marker))
const map = JSON.parse(Buffer.from(mapped.slice(marker.length), 'base64').toString())
assert.deepEqual(map, { version: 3, sources: ['demo.ts'], names: [], mappings: 'AAAA,MAAM,IAAY' })
assert.equal(transform('interface Empty {}', options), '')
assert.throws(() => transform('enum A { a }'), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
assert.throws(() => transform('let x: = 0;', { ...options, sourceUrl: 'bad.ts' }), {
  name: 'SyntaxError', code: 'ERR_INVALID_TYPESCRIPT_SYNTAX', stack: /^bad\.ts:1\nlet x: = 0;\n/,
})
assert.throws(() => transform('module A {}', options), { name: 'SyntaxError', code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
assert.throws(() => transform('', { ...options, sourceMap: 'yes' }), { code: 'ERR_INVALID_ARG_TYPE' })
assert.equal(transform('const y = <number>5', options), 'const y = 5;\n')
'ok'
