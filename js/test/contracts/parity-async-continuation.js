const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { setTimeout: sleep } = require('node:timers/promises')
const storage = new AsyncLocalStorage()
const log = []

// 不同任务以反向顺序恢复，拒绝与 finally 均在各自上下文执行，调用者没有残留。
async function action(label, pending) {
  const before = storage.getStore()
  try {
    await pending
    await sleep(1)
    return [before, storage.getStore(), this.id]
  } catch (error) {
    return [before, storage.getStore(), error.message]
  } finally {
    log.push([label, storage.getStore()])
  }
}
const one = Promise.withResolvers()
const two = Promise.withResolvers()
const first = storage.run('left', () => action.call({ id: 42 }, 'a', one.promise))
const second = storage.run('right', () => action.call({ id: 41 }, 'b', two.promise))
assert.equal(storage.getStore(), undefined)
two.reject(Error('cancel'))
assert.deepEqual(await second, ['right', 'right', 'cancel'])
one.resolve()
assert.deepEqual(await first, ['left', 'left', 42])
assert.deepEqual(log, [['b', 'right'], ['a', 'left']])
assert.equal(storage.getStore(), undefined)

// await 允许跨行，而 yield 之后的换行不能终止表达式。
assert.deepEqual(await storage.run('split', async () => {
  const result = await
    Promise.resolve(2)
  return [result, storage.getStore()]
}), [2, 'split'])

// 嵌套箭头保留原始参数和方法的词法绑定。
async function withArgument(value) {
  const read = () => () => arguments[0]
  const before = storage.getStore()
  await Promise.resolve()
  return [read()(), before]
}
class Parent {
  get value() { return 13 }
}
class Child extends Parent {
  async read() {
    const read = () => super.value
    const before = storage.getStore()
    await Promise.resolve()
    return [read(), before]
  }
}
assert.deepEqual(await storage.run('args', withArgument, 42), [42, 'args'])
assert.deepEqual(await storage.run('method', () => new Child().read()), [13, 'method'])
'ok'
