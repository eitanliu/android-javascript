const assert = require('node:assert/strict')
const vm = require('node:vm')
const context = vm.createContext({ flag: true })

// 空完成值沿用前一条语句。没有执行分支的 if、循环、switch 则返回 undefined。
for (const [code, expected] of [
  ['41 + 1;;;', 42],
  ['42; {} ; { let unused = 1 }', 42],
  ['42; var declaration; function f() { return 19 }', 42],
  ['42; const saved = 20; let count = 1;', 42],
  ['"use strict"; const strictBinding = 2;', 'use strict'],
  ['if (flag) { count++; saved + count; } else { 0; }', 22],
  ['if (!flag) 0; else if (count === 2) 42; else -1;', 42],
  ['42; if (false) 1', undefined],
  ['42; if (true) {}', undefined],
  ['42; while (false) 1', undefined],
  ['42; switch (2) { case 1: 3; break; }', undefined],
  ['switch (2) { case 2: 40; case 3: 42; break; }', 42],
  ['outer: for (let n = 0; n < 3; n++) { n; continue outer }', 2],
  ['label: { 42; break label; 7 }', 42],
  ['try { 42 } finally { 8 }', 42],
  ['try { throw 21 } catch (value) { value * 2 } finally { 0 }', 42],
  ['label: try { 1 } finally { 42; break label }', 42],
  ['42; try { throw 1 } catch {}', undefined],
  ['f() + saved + count + strictBinding', 43],
  ['{}', undefined],
]) {
  assert.equal(vm.runInContext(code, context), expected, code)
}
const program = new vm.Script('if (flag) { ++count; } else { --count; };')
assert.equal(program.runInContext(context), 3)
context.flag = false
assert.equal(program.runInContext(context), 2)

// 按存储对象的身份复制，共享底层字节的不同视图和循环引用必须保持关联。
const bytes = Uint8Array.of(1, 2, 3, 4)
const view = new DataView(bytes.buffer, 1, 2)
context.record = { bytes, view, child: bytes.subarray(1, 3) }
context.record.self = context.record
const returned = vm.runInContext(`
  const snapshot = record
  snapshot.view.setUint8(0, 9)
  snapshot.extra = new Uint8Array(snapshot.bytes.buffer, 2)
  if (snapshot.self === snapshot) snapshot; else null
`, context)
assert.equal(returned, context.record)
assert.equal(returned.bytes, bytes)
assert.equal(returned.view, view)
assert.equal(returned.child.buffer, bytes.buffer)
assert.equal(returned.extra.buffer, bytes.buffer)
assert.equal(returned.extra.byteOffset, 2)
assert.deepEqual([...bytes], [1, 9, 3, 4])
bytes[2] = 17
assert.equal(vm.runInContext('snapshot.extra[0]', context), 17)

// 未捕获异常仍应写回先前的修改，错误附带的对象与后续脚本读到的必须是同一引用。
let failure
try {
  vm.runInContext(`
    if (snapshot) {
      snapshot.count = 42
      const problem = new TypeError('bad input', { cause: snapshot })
      problem.code = 'BAD_INPUT'
      problem.record = snapshot
      throw problem
    }
    'unreachable'
  `, context)
} catch (error) {
  failure = error
}
assert.equal(failure.name, 'TypeError')
assert.equal(failure.message, 'bad input')
assert.equal(failure.code, 'BAD_INPUT')
assert.equal(failure.cause, context.record)
assert.equal(failure.record, context.record)
assert.equal(context.record.count, 42)
assert.equal(vm.runInContext('snapshot === record', context), true)
let value
try {
  vm.runInContext('if (true) throw snapshot; 0', context)
} catch (error) {
  value = error
}
assert.equal(value, context.record)
const detached = { count: 1 }
context.detached = detached
vm.runInContext('const original = detached; delete globalThis.detached; original.count++;', context)
assert.equal('detached' in context, false)
assert.equal(detached.count, 2)
let nativeFailure
try {
  vm.runInContext('const broken = null.missing', context)
} catch (error) {
  nativeFailure = error
}
assert.equal(nativeFailure.name, 'TypeError')
assert.match(nativeFailure.message, /null/)
assert.equal(vm.runInContext('saved + count', context), 22)
'ok'
