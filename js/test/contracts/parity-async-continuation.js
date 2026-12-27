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

// 完成者和登记者使用不同的存储。原生 await 继续执行后，观察它的 then 必须排在后一个 finally 之前。
const read = () => storage.getStore()
const trace = []
const note = label => { trace.push([label, read()]) }
const opened = Promise.withResolvers()
const failed = Promise.withResolvers()
const callbacks = storage.run('registered', () => [
  opened.promise.then(read),
  failed.promise.catch(read),
  Promise.resolve().then(() => note('first')).then(() => note('second')).finally(() => note('finally')),
  Promise.all([1, 2]).then(read),
])
const plain = storage.run('plain', async () => {
  note('start')
  await Promise.resolve()
  note('continued')
  return storage.getStore()
})
const closure = storage.run('closure', async () => {
  await opened.promise
  note('opened')
  return read()
})
const expression = storage.run('expression', async () => ({ value: await opened.promise, context: read() }))
const aggregate = storage.run('all', async () => {
  const values = await Promise.all([opened.promise, plain])
  return [values, read()]
})
const observer = storage.run('observer', () => plain.then(() => note('observed')))
storage.run('settler', () => {
  opened.resolve(3)
  failed.reject(Error('rejected'))
  note('settled')
})
note('outside')
assert.deepEqual(await Promise.all([...callbacks, plain, closure, expression, aggregate, observer]), [
  'registered', 'registered', undefined, 'registered', 'plain', 'closure',
  { value: 3, context: 'expression' }, [[3, 'plain'], 'all'], undefined,
])
assert.deepEqual(trace, [
  ['start', 'plain'], ['settled', 'settler'], ['outside', undefined], ['first', 'registered'],
  ['continued', 'plain'], ['opened', 'closure'], ['second', 'registered'],
  ['observed', 'observer'], ['finally', 'registered'],
])

// 嵌套 await 的拒绝直接进入 catch。离开 finally 时恢复外层，定时器内的闭包继续使用原始存储。
const seen = []
async function nested(wait) {
  try {
    await Promise.resolve(await wait)
  } catch (error) {
    seen.push([error.message, read()])
    await Promise.resolve()
    seen.push(['catch', read()])
  } finally {
    seen.push(['finally', read()])
    await Promise.resolve()
    seen.push(['done', read()])
  }
}
await storage.run('nested', nested, Promise.reject(Error('stop')))
assert.deepEqual(seen, [['stop', 'nested'], ['catch', 'nested'], ['finally', 'nested'], ['done', 'nested']])
const delayed = storage.run('timer', () => new Promise(resolve => setTimeout(async () => {
  await Promise.resolve()
  resolve(read())
}, 1)))
assert.equal(await delayed, 'timer')
assert.equal(read(), undefined)

// 同名普通方法保留原接收者和原始回调身份，不修改 Promise 本身。
const thenable = {
  then(fn) {
    assert.equal(this, thenable)
    assert.equal(fn, read)
    return fn()
  },
}
assert.equal(storage.run('custom', () => thenable.then(read)), 'custom')
assert.equal(read(), undefined)
'ok'
