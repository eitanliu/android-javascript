import { streamIteratorFlag } from './protocol.mjs'

// 连续函数的刷新输出应先传给下游，有状态转换按批次观察完整输入和单个结束标志。
function syncStages(require) {
  const assert = require('node:assert/strict')
  const { pullSync, tapSync } = require('node:stream/iter')
  const events = []
  const text = batch => batch === null ? null : Buffer.concat(batch).toString()
  const observer = tapSync(function (batch) {
    assert.equal(arguments.length, 1)
    events.push(text(batch))
  })
  const descriptor = {
    *transform(input) {
      assert.equal(this, descriptor)
      for (const batch of input) {
        if (batch === null) yield 'done'
        else yield [batch, ['!']]
      }
    },
  }
  const iterable = pullSync('a',
    batch => batch ?? ['b', new DataView(Uint8Array.of(0, 99).buffer, 1)],
    batch => batch ?? 'd', observer, descriptor)
  assert.equal(Object.getPrototypeOf(iterable), null)
  assert.deepEqual(events, [])
  assert.deepEqual([...iterable].map(text), ['a!', 'bc!', 'd!', 'done'])
  assert.deepEqual(events, ['a', 'bc', 'd', null])
  const sample = [Uint8Array.of(1)]
  assert.equal(observer(sample), sample)
  assert.deepEqual([...pullSync([], batch => batch ?? 'tail')].map(text), ['tail'])
  return 'ok'
}

// 选项容器相互隔离。异步生成器的单次转换输出合并成一个批次。
async function asyncStages(require) {
  const assert = require('node:assert/strict')
  const { pull, tap } = require('node:stream/iter')
  const observed = []
  const seen = new Set()
  let signal
  function check(options) {
    assert.equal(Object.getPrototypeOf(options), null)
    assert.equal(seen.has(options), false)
    seen.add(options)
    signal ??= options.signal
    assert.equal(signal, options.signal)
    options.signal = undefined
  }
  const descriptor = {
    async *transform(input, options) {
      assert.equal(this, descriptor)
      check(options)
      for await (const batch of input) {
        if (batch === null) yield 'end'
        else yield batch
      }
    },
  }
  const iterable = pull('x', async function* (batch, options) {
    check(options)
    if (batch === null) yield 'tail'
    else {
      yield batch
      yield [Uint8Array.of(121).buffer, 'z']
    }
  }, tap(async (batch, options) => {
    await Promise.resolve()
    check(options)
    observed.push(batch?.length ?? null)
  }), descriptor)
  const data = []
  for await (const batch of iterable) data.push(Buffer.concat(batch).toString())
  assert.deepEqual(data, ['xyz', 'tail', 'end'])
  assert.deepEqual(observed, [3, 1, null])
  assert.equal(signal.aborted, false)
  return 'ok'
}

// 异步写入未完成时不能开始下一次写入。批量和单块接口各自尝试同步写入。
async function backpressure(require) {
  const assert = require('node:assert/strict')
  const { pipeTo } = require('node:stream/iter')
  const calls = []
  const controller = new AbortController()
  const input = [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3)]
  let release
  const wait = new Promise(resolve => { release = resolve })
  let begin
  const started = new Promise(resolve => { begin = resolve })
  const writer = {
    writeSync(part) {
      calls.push('try' + part[0])
      return part[0] !== 2
    },
    async write(part, options) {
      assert.equal(options.signal, controller.signal)
      calls.push('write' + part[0])
      begin()
      await wait
    },
    endSync() {
      calls.push('tryEnd')
      return -1
    },
    async end(options) {
      assert.equal(options.signal, controller.signal)
      calls.push('end')
    },
  }
  const pending = pipeTo(input, writer, { signal: controller.signal })
  await started
  assert.deepEqual(calls, ['try1', 'try2', 'try2', 'write2'])
  release()
  assert.equal(await pending, 3)
  assert.deepEqual(calls.slice(4), ['try3', 'tryEnd', 'end'])
  calls.length = 0
  writer.writevSync = chunks => {
    calls.push(chunks.length)
    return false
  }
  writer.writev = async chunks => {
    calls.push(...chunks.map(view => view[0]))
  }
  assert.equal(await pipeTo(input, writer, { preventClose: true }), 3)
  assert.deepEqual(calls, [3, 1, 2, 3])
  return 'ok'
}

// 同步写入返回 false 表示拒绝，结束失败和转换异常都要通知写入端。
function syncWriter(require) {
  const assert = require('node:assert/strict')
  const { pipeToSync } = require('node:stream/iter')
  const events = []
  const writer = {
    writeSync(chunk) {
      events.push(chunk.length)
      return true
    },
    writevSync(chunks) {
      events.push(chunks.length)
    },
    endSync() {
      events.push('end')
      return 0
    },
    fail(error) {
      events.push(error.code)
    },
  }
  assert.equal(pipeToSync('a', batch => batch ? [batch, 'b'] : '末', writer), 5)
  assert.deepEqual(events, [2, 3, 'end'])
  events.length = 0
  writer.writeSync = () => false
  assert.throws(() => pipeToSync('a', writer), { code: 'ERR_OUT_OF_RANGE' })
  writer.endSync = () => -1
  assert.throws(() => pipeToSync([], writer), { code: 'ERR_INVALID_STATE' })
  assert.throws(() => pipeToSync('a', writer, { preventFail: true }), { code: 'ERR_OUT_OF_RANGE' })
  assert.deepEqual(events, ['ERR_OUT_OF_RANGE', 'ERR_INVALID_STATE'])
  assert.equal(pipeToSync([], { writeSync() {} }, { preventClose: true }), 0)
  const view = Uint8Array.of(7)
  Object.defineProperty(view, 'byteLength', { value: 1024 })
  assert.equal(pipeToSync('x', batch => batch && view, { writeSync() {} }, { preventClose: true }), 1)
  return 'ok'
}

// 消费者主动终止可以打断阻塞中的读取，外部取消在没有尾部数据时也会传递。
async function cancellation(require) {
  const assert = require('node:assert/strict')
  const { pull, pipeTo } = require('node:stream/iter')
  let ready
  const started = new Promise(resolve => { ready = resolve })
  const source = {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      ready()
      return new Promise(() => {})
    },
  }
  const reader = pull(source)[Symbol.asyncIterator]()
  const stopped = assert.rejects(reader.next(), { name: 'AbortError' })
  await started
  assert.deepEqual(await reader.return('early'), { value: 'early', done: true })
  await stopped
  const control = new AbortController()
  const reason = new Error('end')
  const flush = pull([], async batch => {
    assert.equal(batch, null)
    control.abort(reason)
    return null
  }, { signal: control.signal })
  await assert.rejects(flush[Symbol.asyncIterator]().next(), error => error === reason)
  const failures = []
  const writer = {
    write() { assert.fail('unexpected write') },
    fail(error) { failures.push(error) },
  }
  await assert.rejects(pipeTo('x', writer, { signal: control.signal }), error => error === reason)
  assert.equal(failures.length, 1)
  assert.equal(failures[0], reason)
  return 'ok'
}

// 位置错误在创建管道时报告，转换值和写入异常在消费时报告。
async function failures(require) {
  const assert = require('node:assert/strict')
  const { tap, tapSync, pull, pullSync, pipeTo, pipeToSync } = require('node:stream/iter')
  const invalid = { code: 'ERR_INVALID_ARG_TYPE' }
  for (const observe of [tap, tapSync]) assert.throws(() => observe({}), invalid)
  assert.throws(() => pullSync([], {}), invalid)
  assert.throws(() => pull([], { signal: true }), invalid)
  assert.throws(() => [...pullSync('x', () => [undefined])], invalid)
  assert.throws(() => [...pullSync('x', () => ({ [Symbol.toStringTag]: 'ArrayBuffer' }))], invalid)
  await assert.rejects(pull('x', () => 42)[Symbol.asyncIterator]().next(), invalid)
  assert.throws(() => pipeToSync([], { writeSync() {} }), invalid)
  await assert.rejects(pipeTo([]), { code: 'ERR_INVALID_ARG_VALUE' })
  const error = new Error('observer')
  let failed
  const writer = {
    write() { assert.fail('unexpected write') },
    fail(cause) { failed = cause },
  }
  const observer = tap(async () => { throw error })
  await assert.rejects(pipeTo('x', observer, writer), cause => cause === error)
  assert.equal(failed, error)
  return 'ok'
}

// 同一个普通回调交给两种管道。同步调用必须直接返回，异步调用才可在独立上下文求值。
async function callbackContexts() {
  const assert = require('node:assert/strict')
  const vm = require('node:vm')
  const { pull, pullSync, tap, text, textSync, pipeTo } = require('node:stream/iter')
  const order = []
  function convert(batch, options) {
    assert.equal(this[0], convert)
    order.push([batch === null ? 'end' : 'data', arguments.length])
    if (!options || batch === null) return batch
    const output = vm.runInNewContext('[new Uint8Array([65, 66])]')
    order.push(['converted', output[0][0]])
    return output
  }
  const stream = pull('sample', convert)
  assert.deepEqual(order, [])
  assert.equal(textSync(pullSync('sync', convert)), 'sync')
  assert.deepEqual(order, [['data', 1], ['end', 1]])
  assert.equal(await text(stream), 'AB')
  const observer = tap(batch => {
    if (batch) order.push(['tap', vm.runInNewContext('6 * 7')])
  })
  const writer = {
    write(chunk) {
      assert.equal(this, writer)
      order.push(['write', vm.runInNewContext('1 + 1'), chunk[0]])
    },
    end() {
      assert.equal(this, writer)
      order.push(['flush', vm.runInNewContext('2 + 2')])
    },
  }
  assert.equal(await pipeTo('x', observer, writer), 1)
  writer.writev = function (chunks) {
    assert.equal(this, writer)
    order.push(['writev', chunks.length, vm.runInNewContext('3 + 3')])
  }
  assert.equal(await pipeTo([Uint8Array.of(1), Uint8Array.of(2)], writer), 2)
  assert.deepEqual(order, [
    ['data', 1], ['end', 1], ['data', 2], ['converted', 65], ['end', 2],
    ['tap', 42], ['write', 2, 120], ['flush', 4], ['writev', 2, 6], ['flush', 4],
  ])
  let calls = 0
  const rejected = pull('stop', chunk => {
    calls++
    if (chunk) return vm.runInNewContext('throw new Error("callback failed")')
    return null
  })
  await assert.rejects(text(rejected), /callback failed/)
  assert.equal(calls, 1)
  return order
}

// 直接返回宿主操作的分支没有执行时，不能凭空多出一次微任务。需要捕获的异常仍须留在原 try 内。
async function callbackOrder() {
  const assert = require('node:assert/strict')
  const vm = require('node:vm')
  const { pull, text } = require('node:stream/iter')
  const order = []
  const first = batch => {
    if (batch === null) return null
    order.push('first')
    queueMicrotask(() => order.push('microtask'))
    if (batch[0].byteLength > 1) return vm.runInNewContext('[new Uint8Array([122])]')
    return batch
  }
  function second(batch) {
    if (batch !== null) order.push('second')
    return batch
  }
  assert.equal(await text(pull('s', first, second)), 's')
  assert.deepEqual(order, ['first', 'second', 'microtask'])
  const recover = batch => {
    if (batch === null) return null
    try {
      order.push('before')
      return vm.runInNewContext('throw new Error("test failure")')
    } catch (error) {
      assert.match(error.message, /test failure/)
      order.push('caught')
      return batch
    } finally {
      order.push('finally')
    }
  }
  assert.equal(await text(pull('x', recover, second)), 'x')
  assert.deepEqual(order.slice(3), ['before', 'caught', 'finally', 'second'])
  return order
}

export function iterPipelineCases() {
  return [
    ['sync-stages', syncStages, ['pullSync', 'tapSync']],
    ['async-stages', asyncStages, ['pull', 'tap']],
    ['callback-contexts', callbackContexts, ['pull', 'pullSync', 'pipeTo', 'tap', 'text', 'textSync']],
    ['callback-order', callbackOrder, ['pull', 'text']],
    ['backpressure', backpressure, ['pipeTo']],
    ['sync-writer', syncWriter, ['pipeToSync']],
    ['cancel', cancellation, ['pull', 'pipeTo']],
    ['errors', failures, ['tap', 'tapSync', 'pull', 'pullSync', 'pipeTo', 'pipeToSync']],
  ].map(([suffix, run, methods]) => {
    const id = 'behavior/iter-pipeline-' + suffix
    const apis = methods.map(name => 'node:stream/iter.' + name)
    const type = suffix === 'errors' || suffix === 'cancel' ? 'error' : 'call'
    return {
      id, category: 'behavior', filename: id + '.cjs', flags: [streamIteratorFlag],
      modules: suffix.startsWith('callback-') ? ['node:stream/iter', 'node:vm'] : ['node:stream/iter'], apis,
      iterVerificationTypes: Object.fromEntries(apis.map(path => [path, type])),
      source: 'return await (' + run.toString() + ')(require)',
    }
  })
}
