import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from '../platform-operations'
import { awaitableCallback } from '../host-sync'
import { isCodecTransform } from './protocol'
import { from, fromSync } from './source'

function requireFunction(value, name) {
  if (typeof value !== 'function') invalidArgumentType(name, 'of type function', value)
}

export function tapSync(callback) {
  requireFunction(callback, 'callback')
  return batch => {
    callback(batch)
    return batch
  }
}

export function tap(callback) {
  requireFunction(callback, 'callback')
  const observe = awaitableCallback(callback)
  return async (batch, options) => {
    await observe(batch, options)
    return batch
  }
}

function checkStages(stages) {
  for (const [index, stage] of stages.entries()) {
    if (typeof stage !== 'function' && typeof stage?.transform !== 'function') {
      invalidArgumentType('transforms[' + index + ']', 'of type function or an Object with transform()', stage)
    }
  }
}

function isOptions(last) {
  return last !== null && typeof last === 'object' && !('write' in last) && !('transform' in last)
}

function checkedSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  return signal
}

function asError(reason) {
  return reason instanceof Error ? reason : failure(Error, 'ERR_OPERATION_FAILED', 'Operation failed: ' + String(reason))
}

let encoder
const typed = Object.getPrototypeOf(Uint8Array.prototype)
const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key)?.get
const kind = getter(typed, Symbol.toStringTag)
const bufferOf = getter(typed, 'buffer')
const sizeOfView = getter(typed, 'byteLength')
const offsetOf = getter(typed, 'byteOffset')
const isBytes = value => ArrayBuffer.isView(value) && kind.call(value) === 'Uint8Array'
const detached = getter(ArrayBuffer.prototype, 'detached')
const bufferSize = getter(ArrayBuffer.prototype, 'byteLength')
const sharedSize = typeof SharedArrayBuffer === 'function' && getter(SharedArrayBuffer.prototype, 'byteLength')

function backingSize(buffer) {
  try {
    return bufferSize.call(buffer)
  } catch {
    if (sharedSize) {
      try {
        return sharedSize.call(buffer)
      } catch {}
    }
  }
}

function byteView(value) {
  const type = kind.call(value)
  if (type === 'Uint8Array') return value
  if (type) return new Uint8Array(bufferOf.call(value), offsetOf.call(value), sizeOfView.call(value))
  const read = key => getter(DataView.prototype, key).call(value)
  return new Uint8Array(read('buffer'), read('byteOffset'), read('byteLength'))
}

function invalidResult(value, async, nested) {
  const types = ['Uint8Array', 'ArrayBuffer', 'ArrayBufferView']
  if (!nested) types.push('Array')
  types.push('Iterable')
  if (async) {
    types.push('AsyncIterable')
    if (!nested) types.push('Promise')
  }
  const last = types.pop()
  const expected = 'of type string or an instance of ' + types.join(', ') + ', or ' + last
  invalidArgumentType(nested ? 'value' : 'result', expected + (nested ? '' : ' or null'), value)
}

// 每次函数调用或有状态转换的每次产出对应一个批次。同步迭代器内部不能再嵌入异步源。
function collect(value, output, async, nested) {
  if (typeof value === 'string') output.push((encoder ??= new TextEncoder()).encode(value))
  else if (ArrayBuffer.isView(value)) output.push(byteView(value))
  else if (value && typeof value === 'object' && backingSize(value) !== undefined) {
    output.push(new Uint8Array(value))
  } else if (async && typeof value?.[Symbol.asyncIterator] === 'function') {
    return collectAsync(value, output)
  } else if (typeof value?.[Symbol.iterator] === 'function') {
    for (const item of value) collect(item, output, false, true)
  } else invalidResult(value, async, nested)
}

async function collectAsync(iterable, output) {
  for await (const part of iterable) {
    const pending = collect(part, output, true, true)
    if (pending) await pending
  }
  return output
}

function normalize(value, async, nested = false) {
  if (value === null) return []
  if (Array.isArray(value) && (async || !nested)) {
    let valid = true
    for (let i = 0; i < value.length; i++) {
      if (!isBytes(value[i])) {
        valid = false
        break
      }
    }
    if (valid) return value
  }
  if (async && !nested && (value instanceof Promise || Object.prototype.toString.call(value) === '[object Promise]')) {
    try {
      return Promise.prototype.then.call(value, result => normalize(result, true))
    } catch {
      invalidResult(value, true, false)
    }
  }
  const output = []
  return collect(value, output, async, nested) ?? output
}

// 结束时依次将上游剩余批次和 null 交给每个函数，所有刷新完成后才向消费者交付尾部。
function* dispatch(group, input, signal) {
  let pending = input === null ? [] : [input]
  for (let index = 0; index < group.length; index++) {
    if (input === null) pending.push(null)
    const next = []
    for (const batch of pending) {
      // 原生管道以变换函数数组为接收者。同步入口保留原函数，异步入口不重放副作用。
      const result = signal
        ? Reflect.apply(awaitableCallback(group[index]), group, [batch, { __proto__: null, signal }])
        : group[index](batch)
      const output = yield normalize(result, !!signal)
      if (output.length) next.push(output)
    }
    pending = next
  }
  return pending
}

function* ending(source) {
  yield* source
  yield null
}

async function* endingAsync(source) {
  yield* source
  yield null
}

function* syncStage(source, group, _, transform) {
  const input = ending(source)
  if (transform) {
    for (const part of transform.call(group, input)) {
      const batch = normalize(part, false, true)
      if (batch.length) yield batch
    }
    return
  }
  for (const batch of input) {
    const task = dispatch(group, batch)
    let step = task.next()
    while (!step.done) step = task.next(step.value)
    yield* step.value
  }
}

async function* asyncStage(source, group, signal, transform) {
  if (transform) {
    const input = isCodecTransform(group) ? source : endingAsync(source)
    for await (const part of transform.call(group, input, { __proto__: null, signal })) {
      const result = normalize(part, true, true)
      const batch = Array.isArray(result) ? result : await result
      if (batch.length) yield batch
    }
    return
  }
  for await (const batch of endingAsync(source)) {
    const task = dispatch(group, batch, signal)
    let step = task.next()
    while (!step.done) step = task.next(Array.isArray(step.value) ? step.value : await step.value)
    yield* step.value
  }
}

function compose(source, stages, signal) {
  const build = signal ? asyncStage : syncStage
  let start = 0
  for (let i = 0; i < stages.length; i++) {
    const receiver = stages[i]
    const transform = receiver.transform
    if (typeof transform !== 'function') continue
    if (start < i) source = build(source, stages.slice(start, i), signal)
    source = build(source, receiver, signal, transform)
    start = i + 1
  }
  return start === stages.length ? source : build(source, stages.slice(start), signal)
}

export function pullSync(source, ...stages) {
  const input = fromSync(source)
  checkStages(stages)
  return {
    __proto__: null,
    *[Symbol.iterator]() {
      yield* compose(input, stages)
    },
  }
}

// 等待上游 next 时可取消。取消时仍通知上游关闭，但不等待可能被这次 next 阻塞的 return。
async function* interruptible(source, signal) {
  const reader = source[Symbol.asyncIterator]()
  let finished = false
  try {
    while (!finished) {
      signal.throwIfAborted()
      let abort
      const stopped = new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      let item
      try {
        item = await Promise.race([reader.next(), stopped])
      } finally {
        signal.removeEventListener('abort', abort)
      }
      finished = item.done
      if (!finished) {
        signal.throwIfAborted()
        yield item.value
      }
    }
  } finally {
    if (!finished && typeof reader.return === 'function') {
      const cleanup = reader.return()
      if (signal.aborted) Promise.resolve(cleanup).catch(() => {})
      else await cleanup
    }
  }
}

function cancelled() {
  return new DOMException('Aborted', 'AbortError')
}

async function* lifecycle(source, stages, signal) {
  signal?.throwIfAborted()
  const input = signal ? interruptible(source, signal) : source
  if (!stages.length) {
    yield* input
    return
  }
  const guard = new AbortController()
  const stop = () => guard.abort(signal.reason ?? cancelled())
  signal?.addEventListener('abort', stop, { once: true })
  let complete = false
  try {
    for await (const batch of compose(input, stages, guard.signal)) {
      guard.signal.throwIfAborted()
      yield batch
    }
    guard.signal.throwIfAborted()
    complete = true
  } catch (reason) {
    guard.abort(asError(reason))
    throw reason
  } finally {
    signal?.removeEventListener('abort', stop)
    if (!complete && !guard.signal.aborted) guard.abort(cancelled())
  }
}

export function pull(source, ...stages) {
  const options = isOptions(stages.at(-1)) ? stages.pop() : undefined
  checkStages(stages)
  const signal = checkedSignal(options?.signal)
  const input = from(source)
  signal?.throwIfAborted()
  return {
    __proto__: null,
    [Symbol.asyncIterator]() {
      const local = new AbortController()
      const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal
      const iterator = lifecycle(input, stages, combined)
      return {
        __proto__: null,
        next(value) {
          return iterator.next(value)
        },
        return(value) {
          local.abort(cancelled())
          return iterator.return(value)
        },
        throw(reason) {
          local.abort(reason)
          return iterator.throw(reason)
        },
        [Symbol.asyncIterator]() {
          return this
        },
      }
    },
  }
}

function destination(args, method) {
  const last = args.at(-1)
  const count = args.length - (isOptions(last) && typeof last[method] !== 'function' ? 1 : 0)
  if (!count) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'args' pipeTo requires a writer argument. Received " + inspect(args))
  }
  const writer = args[count - 1]
  if (typeof writer?.[method] !== 'function') invalidArgumentType('writer', 'object with a ' + method + ' method', writer)
  const options = args[count] ?? Object.create(null)
  const stages = args.slice(0, count - 1)
  checkStages(stages)
  return { writer, options, stages }
}

function reportFailure(writer, options, reason) {
  if (!options.preventFail) writer.fail?.(asError(reason))
  throw reason
}

// 在写入批次的第一块之前保存所有视图的范围，避免回调修改后续视图而影响计数。
function remember(view) {
  const buffer = bufferOf.call(view)
  const byteLength = sizeOfView.call(view)
  const byteOffset = offsetOf.call(view)
  const size = backingSize(buffer)
  const wasDetached = size === 0 && detached && buffer instanceof ArrayBuffer ? detached.call(buffer) : undefined
  return () => {
    if (size !== backingSize(buffer) || wasDetached !== undefined && detached.call(buffer) !== wasDetached ||
        byteLength !== sizeOfView.call(view) || byteOffset !== offsetOf.call(view)) {
      throw failure(TypeError, 'ERR_INVALID_STATE', 'Invalid state: Byte view was resized or detached after being accepted')
    }
    return view
  }
}

function writes(batch, vector) {
  const views = Array.from(batch, remember)
  if (!vector || views.length < 2) return views
  return [() => views.map(read => read())]
}

function sizeOf(value) {
  return Array.isArray(value) ? value.reduce((sum, chunk) => sum + sizeOfView.call(chunk), 0) : sizeOfView.call(value)
}

export function pipeToSync(source, ...args) {
  const { writer, options, stages } = destination(args, 'writeSync')
  const vector = typeof writer.writevSync === 'function'
  const end = writer.endSync
  if (!options.preventClose) requireFunction(end, 'writer.endSync')
  const input = fromSync(source)
  let total = 0
  try {
    for (const batch of compose(input, stages)) {
      for (const read of writes(batch, vector)) {
        const value = read()
        const accepted = Array.isArray(value) ? writer.writevSync(value) : writer.writeSync(value)
        const size = sizeOf(read())
        if (accepted === false) {
          throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "write" is out of range. It must be within byte budget. Received \'budget exhausted\'')
        }
        total += size
      }
    }
    if (!options.preventClose && end.call(writer) < 0) {
      throw failure(Error, 'ERR_INVALID_STATE', 'Invalid state: Writer could not be closed synchronously')
    }
    return total
  } catch (error) {
    reportFailure(writer, options, error)
  }
}

export async function pipeTo(source, ...args) {
  const { writer, options, stages } = destination(args, 'write')
  const signal = checkedSignal(options.signal)
  try {
    signal?.throwIfAborted()
  } catch (reason) {
    reportFailure(writer, options, reason)
  }
  const input = from(source)
  const batches = stages.length || signal ? lifecycle(input, stages, signal) : input
  const vector = typeof writer.writev === 'function'
  const sync = typeof writer.writeSync === 'function'
  const syncVector = typeof writer.writevSync === 'function'
  const syncEnd = typeof writer.endSync === 'function'
  const settings = () => signal ? { __proto__: null, signal } : undefined
  let total = 0
  try {
    for await (const batch of batches) {
      signal?.throwIfAborted()
      let fallback = false
      for (const read of writes(batch, vector)) {
        const value = read()
        const many = Array.isArray(value)
        let ready = many ? syncVector && writer.writevSync(value) : sync && writer.writeSync(value)
        if (!ready) {
          // 首次需要等待时，按异步写入路径重新尝试当前块，其余块各自判断背压。
          if (!many && sync && !fallback) ready = writer.writeSync(read())
          fallback = true
          if (!ready) {
            const write = awaitableCallback(many ? writer.writev : writer.write)
            const pending = Reflect.apply(write, writer, [read(), settings()])
            if (pending !== undefined) await pending
          }
        }
        total += sizeOf(read())
      }
    }
    if (!options.preventClose && (!syncEnd || writer.endSync() < 0)) {
      const end = awaitableCallback(writer.end)
      await (end == null ? undefined : Reflect.apply(end, writer, [settings()]))
    }
    return total
  } catch (error) {
    reportFailure(writer, options, error)
  }
}
