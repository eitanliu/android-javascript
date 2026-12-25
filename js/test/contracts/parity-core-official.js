const strict = require('node:assert/strict')
const { Assert, CallTracker } = require('node:assert')
const events = require('node:events')
const util = require('node:util')

// 标准事件监听器与 EventTarget 共享查询入口，收到事件后撤销取消监听。
const emitter = new events.EventEmitter()
const controller = new AbortController()
strict.equal(emitter.constructor, events.EventEmitter)
strict.equal(events.getMaxListeners(controller.signal), 0)
const ready = events.once(emitter, 'ready', { signal: controller.signal })
strict.equal(events.listenerCount(controller.signal, 'abort'), 1)
emitter.emit('ready', 1, 2)
strict.deepStrictEqual(await ready, [1, 2])
strict.equal(events.listenerCount(controller.signal, 'abort'), 0)
await strict.rejects(events.once(emitter, 'unused', { signal: {} }), { code: 'ERR_INVALID_ARG_TYPE' })
strict.throws(() => emitter.setMaxListeners(-1), { code: 'ERR_OUT_OF_RANGE' })
strict.throws(() => emitter.setMaxListeners('1'), { code: 'ERR_INVALID_ARG_TYPE' })
strict.throws(() => emitter.on('x', null), { code: 'ERR_INVALID_ARG_TYPE' })
strict.throws(() => emitter.emit('error', 'failure'), { code: 'ERR_UNHANDLED_ERROR', message: "Unhandled error. ('failure')" })
const removed = []
const key = Symbol('registered')
emitter.on('removeListener', type => removed.push(type))
emitter.on(key, () => {})
emitter.removeAllListeners()
strict.deepStrictEqual(removed, [key])

// 捕获拒绝时 then 只能读取一次，用户监视器先于 error 监听器执行。
const stream = new events.EventEmitter({ captureRejections: true })
let accessed = 0
const problem = new Error('captured')
const sequence = []
stream.on(events.errorMonitor, err => sequence.push(err))
const done = new Promise(resolve => stream.once('error', resolve))
stream.on('work', () => ({
  get then() {
    accessed++
    return (_, reject) => reject(problem)
  },
}))
stream.emit('work')
strict.equal(await done, problem)
strict.equal(accessed, 1)
strict.deepStrictEqual(sequence, [problem])
const iterator = events.on(stream, 'chunk')
stream.emit('chunk', 'buffered')
strict.deepStrictEqual(await iterator.return(), { value: undefined, done: true })
strict.deepStrictEqual(await iterator.next(), { value: ['buffered'], done: false })
strict.deepStrictEqual(await iterator.next(), { value: undefined, done: true })

// 跟踪器不改变函数形状，调用记录和返回快照相互独立。
const tracker = new CallTracker()
function sum(a, b, c = 1) { return a + b + c }
const call = tracker.calls(sum, 2)
strict.equal(call.length, 2)
strict.equal(call.name, 'sum')
strict.equal(call(2, 3), 6)
const snapshot = tracker.getCalls(call)
strict.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0]) && Object.isFrozen(snapshot[0].arguments))
call(1, 2)
tracker.verify()
strict.equal(snapshot.length, 1)
strict.throws(() => tracker.getCalls(sum), { code: 'ERR_INVALID_ARG_VALUE' })
strict.throws(() => tracker.calls(sum, 0), { code: 'ERR_OUT_OF_RANGE' })
tracker.reset()
tracker.calls(function missing() {})
strict.throws(() => tracker.verify(), { message: 'Functions were not called the expected number of times' })

// 跳过原型比较仍检查嵌套数据、类型和原因，解构后仅保留严格方法映射。
class A { constructor(n) { this.n = n } }
class B { constructor(n) { this.n = n } }
const left = { detail: new A(42) }
const right = { detail: new B(42) }
const options = new Assert({ skipPrototype: true, diff: 'full' })
options.deepStrictEqual(left, right)
strict.equal(util.isDeepStrictEqual(left, right), false)
strict.equal(util.isDeepStrictEqual(left, right, true), true)
strict.equal(util.isDeepStrictEqual(left, { detail: new B('42') }, true), false)
const { deepStrictEqual } = options
strict.throws(() => deepStrictEqual(left, right), { code: 'ERR_ASSERTION', diff: 'simple' })
strict.throws(() => options.strictEqual(1, 2), { diff: 'full' })
strict.notDeepStrictEqual(new Error('x', { cause: undefined }), new Error('x'))
strict.notDeepStrictEqual(new Error('x', { cause: Error('a') }), new Error('x', { cause: Error('b') }))
strict.partialDeepStrictEqual(Uint8Array.of(1, 2, 3).buffer, Uint8Array.of(1, 3).buffer)
strict.partialDeepStrictEqual(new A(42), { n: 42 })
strict.notDeepStrictEqual(Object.assign(/x/g, { lastIndex: 1 }), /x/g)
strict.notDeepStrictEqual(new URL('https://example.org/a'), new URL('https://example.org/b'))
strict.notDeepStrictEqual(Promise.resolve(), Promise.resolve())
strict.equal(util.isPartialDeepStrictEqual([,], [undefined]), false)
strict.equal(util.isPartialDeepStrictEqual(Object.assign([1], { x: 1 }), Object.assign([1], { x: 2 })), false)
const marker = Symbol('extra')
const first = Object.assign(new Uint8Array([1]), { [marker]: 'first' })
const other = Object.assign(new Uint8Array([1]), { [marker]: 'other' })
strict.equal(util.isPartialDeepStrictEqual(first, other), false)
const one = {}
const two = {}
one.next = one
two.next = { next: two }
strict.notDeepStrictEqual(one, two)
strict.notDeepStrictEqual(two, one)
strict.equal(util.isPartialDeepStrictEqual(one, two), false)
await strict.rejects(strict.rejects(() => undefined), { code: 'ERR_INVALID_RETURN_VALUE' })
await strict.rejects(strict.doesNotReject(3), { code: 'ERR_INVALID_ARG_TYPE' })
strict.throws(() => util.deprecate(sum, 'sum', 1), { code: 'ERR_INVALID_ARG_TYPE' })
function Base() {}
function Child() {}
const prototype = Child.prototype
util.inherits(Child, Base)
strict.equal(Child.prototype, prototype)
strict.equal(Object.getOwnPropertyDescriptor(Child, 'super_').enumerable, false)
strict.equal(new Child() instanceof Base, true)
strict.equal(util.stripVTControlCharacters('\x1b[38:2:255:0:0mtext\x1b[0m'), 'text')
class Sample {}
const detached = Object.setPrototypeOf(new Sample(), null)
const stackHook = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')
strict.equal(util.format('%s', detached), '[Sample: null prototype] {}')
strict.equal(util.inspect(detached), '[Sample: null prototype] {}')
strict.deepStrictEqual(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace'), stackHook)
strict.equal(Object.hasOwn(detached, 'constructor'), false)

// run、异常退出和显式释放仅还原本实例，不能回滚其他存储在期间完成的更新。
const { AsyncLocalStorage } = require('node:async_hooks')
const outer = new AsyncLocalStorage({ defaultValue: 'default' })
const inner = new AsyncLocalStorage()
outer.enterWith('base')
outer.run('outer', () => {
  inner.enterWith('entered')
  inner.run('inner', () => outer.disable())
  strict.equal(outer.getStore(), 'default')
})
strict.equal(outer.getStore(), 'base')
strict.equal(inner.getStore(), 'entered')
strict.throws(() => outer.run('nested', () => {
  inner.enterWith('kept')
  throw problem
}), error => error === problem)
strict.equal(outer.getStore(), 'base')
strict.equal(inner.getStore(), 'kept')
const scope = outer.withScope('scope')
inner.enterWith('updated')
scope.dispose()
outer.enterWith('new')
scope[Symbol.dispose]()
strict.equal(outer.getStore(), 'new')
strict.equal(inner.getStore(), 'updated')
'ok'
