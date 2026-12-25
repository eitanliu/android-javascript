const assert = require('node:assert/strict')
const { stripTypeScriptTypes: strip } = require('node:module')
assert.equal(strip, (await import('node:module')).stripTypeScriptTypes)
assert.equal(strip.length, 1)

// 比较原生 Node.js 输出的实际字符，包括类型声明占位、泛型、空行和多字节空白。
const cases = [
  ['const x: number = 42;', 'const x         = 42;'],
  ['interface X { p: string }\nconst x: X = { p: "ok" };', '                         \nconst x    = { p: "ok" };'],
  ['function id<T>(v: T): T { return v! }', 'function id   (v   )    { return v  }'],
  ['const fn = <T,>(value: T) => value as T;', 'const fn =     (value   ) => value     ;'],
  ['const result = id<number>(42) satisfies number;', 'const result = id        (42)                 ;'],
  ['function f(this: unknown, x?: number): number {return x!}', 'function f(               x         )         {return x }'],
  ['type A=string;\r\nconst a : A = "aa";', '              \r\nconst a     = "aa";'],
  ['type X = "é中😀";', '          \u00a0\u2002 \ufeff  '],
  ['const target = "a:b" as string;', 'const target = "a:b"          ;'],
  ['import {type Shape, value, type Code} from "fixture";', 'import {            value,          } from "fixture";'],
  ['export {type Shape, value, type Code} from "fixture";', 'export {            value,          } from "fixture";'],
  ['class C<T> implements X {private readonly value?: T;}', 'class C                 {                 value    ;}'],
  ['x()\ntype A=number;\n[0]', 'x()\n;             \n[0]'],
]
for (const [source, target] of cases) {
  const result = strip(source)
  assert.equal(result, target)
  assert.equal(result.length, source.length)
  assert.equal(Buffer.byteLength(result), Buffer.byteLength(source))
}
assert.equal(strip('const x: number = 42;', { sourceUrl: 'input.ts' }), 'const x         = 42;\n\n//# sourceURL=input.ts')

// 类型位置中的同名文本不能改变运行期对象、注释、正则或模板表达式。
const source = [
  'type Alias = number;',
  'function identity<T>(n: T): T { return n }',
  'const data: { value: Alias } = { value: identity<number>(21) };',
  'const twice = (n: Alias): number => n * 2;',
  'const label = `result: ${twice(data.value!)}`;',
  'const hits = /result: 42/.test(label); // as string',
].join('\n')
const js = strip(source)
assert.ok(js.includes('// as string'))
assert.equal(new Function(js + '\nreturn hits && label')(), 'result: 42')
for (const invalid of [null, 42, {}, []]) assert.throws(() => strip(invalid), { code: 'ERR_INVALID_ARG_TYPE' })
for (const options of [{ sourceMap: 1 }, { sourceUrl: null }, null]) {
  assert.throws(() => strip('', options), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.throws(() => strip('', { sourceMap: true }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => strip('', { mode: 'other' }), { code: 'ERR_INVALID_ARG_VALUE' })
assert.throws(() => strip('let value: = 42'), { code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' })
for (const input of [
  'enum Color { Blue }',
  'namespace Demo { export const value = 42 }',
  'class A { constructor(public value: number) {} }',
  'import api = require("package");',
  'export = api;',
  'const value = <number>42;',
]) {
  assert.throws(() => strip(input), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' })
}
'ok'
