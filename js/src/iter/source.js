import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from '../platform-operations'
import { isBatchIterator } from '../stream-iter'

const sync = Symbol.for('Stream.toStreamable')
const async = Symbol.for('Stream.toAsyncStreamable')
const batchSize = 128
const typed = Object.getPrototypeOf(Uint8Array.prototype)
const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key).get
const tag = getter(typed, Symbol.toStringTag)
const views = [typed, DataView.prototype].map(prototype =>
  ['buffer', 'byteOffset', 'byteLength'].map(name => getter(prototype, name)))
const lengths = [getter(ArrayBuffer.prototype, 'byteLength')]
if (typeof SharedArrayBuffer === 'function') lengths.push(getter(SharedArrayBuffer.prototype, 'byteLength'))
const isBytes = value => ArrayBuffer.isView(value) && tag.call(value) === 'Uint8Array'
const iterable = value => typeof value?.[Symbol.iterator] === 'function'
const asynchronous = value => typeof value?.[Symbol.asyncIterator] === 'function'
let encoder

function batch(value) {
  if (!Array.isArray(value)) return false
  for (let i = 0; i < value.length; i++) if (!isBytes(value[i])) return false
  return true
}

function invalid(name, value, allowAsync) {
  const expected = allowAsync
    ? 'of type string or an instance of ArrayBuffer, ArrayBufferView, Iterable, or AsyncIterable or one of toStreamable or toAsyncStreamable'
    : 'of type string or an instance of ArrayBuffer, ArrayBufferView, or Iterable or an toStreamable'
  invalidArgumentType(name, expected, value)
}

// 通过内建访问器读取跨上下文字节视图，不扩大到整个底层缓冲区。Uint8Array 和 Buffer 保留原身份。
function chunk(value) {
  if (typeof value === 'string') {
    encoder ??= new TextEncoder()
    return encoder.encode(value)
  }
  if (ArrayBuffer.isView(value)) {
    if (isBytes(value)) return value
    const [buffer, offset, size] = views[tag.call(value) ? 0 : 1]
    return new Uint8Array(buffer.call(value), offset.call(value), size.call(value))
  }
  if (!value || typeof value !== 'object') return
  for (const size of lengths) {
    try {
      size.call(value)
    } catch {
      continue
    }
    return new Uint8Array(value)
  }
}

function* batches(values) {
  if (!values.length) return
  if (values.length <= batchSize) yield values
  else {
    for (let start = 0; start < values.length; start += batchSize) {
      yield Array.prototype.slice.call(values, start, start + batchSize)
    }
  }
}

function* flatten(value) {
  const data = chunk(value)
  if (data) yield data
  else if (typeof value === 'object' && typeof value?.[sync] === 'function') yield* flatten(value[sync]())
  else if (iterable(value)) {
    for (const entry of value) yield* flatten(entry)
  } else invalid('value', value, false)
}

// 同步源中相邻的 Uint8Array 共用一批。遇到嵌套值或显式批次时，先交付以前的字节。
function* groups(source) {
  let bytes = []
  for (const value of source) {
    if (isBytes(value)) {
      bytes.push(value)
      if (bytes.length < batchSize) continue
    }
    if (bytes.length) {
      yield { bytes }
      bytes = []
    }
    if (!isBytes(value)) {
      if (batch(value)) yield { bytes: value }
      else yield { value }
    }
  }
  if (bytes.length) yield { bytes }
}

function* synchronousSource(source) {
  for (const group of groups(source)) {
    if (group.bytes) {
      yield* batches(group.bytes)
      continue
    }
    let items = []
    for (const piece of flatten(group.value)) {
      items.push(piece)
      if (items.length === batchSize) {
        yield items
        items = []
      }
    }
    if (items.length) yield items
  }
}

function immediate(input) {
  if (input == null) invalidArgumentType('input', 'a non-null value', input)
  const data = chunk(input)
  // 单个视图复用内容但重新创建外层批次。空数组在创建时判定，非空字节数组保留调用方提供的批次。
  if (data) return function* () { yield [data] }
  if (!Array.isArray(input)) return
  if (!input.length) return function* () {}
  if (isBytes(input[0]) && Array.prototype.every.call(input, isBytes)) {
    return function* () {
      if (input.length <= batchSize) yield input
      else yield* batches(input)
    }
  }
}

export function fromSync(input) {
  const direct = immediate(input)
  if (direct) return { __proto__: null, [Symbol.iterator]: direct }
  if (typeof input[sync] === 'function') return fromSync(input[sync]())
  if (iterable(input)) return { __proto__: null, [Symbol.iterator]: () => synchronousSource(input) }
  if (asynchronous(input)) invalidArgumentType('input', 'a synchronous input, not an async iterable', input)
  if (typeof input === 'object' && typeof input.then === 'function') {
    invalidArgumentType('input', 'a synchronous input, not a promise', input)
  }
  invalid('input', input, false)
}

// 归一化只等待当前步骤。return/throw 必须能打断悬挂的 next 或协议 Promise。
function interruptible(run) {
  const state = { stopped: false }
  const iterator = run(state)
  function stop(reason, throwing) {
    if (state.stopped) return
    state.stopped = true
    state.reason = reason
    state.throwing = throwing
    state.cancel?.(reason)
  }
  return {
    __proto__: null,
    next(value) { return iterator.next(value) },
    return(value) {
      stop(new DOMException('Aborted', 'AbortError'), false)
      return iterator.return(value)
    },
    throw(error) {
      stop(error, true)
      return iterator.throw(error)
    },
    [Symbol.asyncIterator]() { return this },
  }
}

function check(state) {
  if (state.stopped) throw state.reason
}

async function waiting(state, task) {
  const pending = Promise.withResolvers()
  state.cancel = pending.reject
  Promise.resolve(task).then(pending.resolve, pending.reject)
  if (state.stopped) pending.reject(state.reason)
  try {
    const result = await pending.promise
    check(state)
    return result
  } finally {
    state.cancel = undefined
  }
}

function step(result, method) {
  if (result !== null && (typeof result === 'object' || typeof result === 'function')) return result
  const received = result == null ? String(result) : 'type ' + typeof result + ' (' + String(result) + ')'
  throw Object.assign(new TypeError('Expected an object to be returned from the "iterator.' +
    method + '()" function but got ' + received + '.'), { code: 'ERR_INVALID_RETURN_VALUE' })
}

async function* read(source, state) {
  const iterator = source[Symbol.asyncIterator]()
  const next = iterator.next
  let reading = false
  let done = false
  try {
    while (!done) {
      check(state)
      reading = true
      const result = step(await waiting(state, next.call(iterator)), 'next')
      done = !!result.done
      const value = result.value
      reading = false
      check(state)
      if (!done) yield { value }
    }
  } finally {
    // 正常中止等待源完成清理。强制取消在途拉取时不让清理异常或悬挂覆盖最初的原因。
    if (!done && (state.throwing || reading && state.stopped)) {
      Promise.resolve().then(() => iterator.return?.()).catch(() => {})
    } else if (!done && !reading && typeof iterator.return === 'function') {
      step(await iterator.return(), 'return')
    }
  }
}

async function* flattenAsync(value, allowAsync, state) {
  check(state)
  if (value instanceof Promise) {
    yield* flattenAsync(await waiting(state, value), allowAsync, state)
    return
  }
  const data = chunk(value)
  if (data) {
    yield data
    return
  }
  const protocol = typeof value === 'object' && typeof value?.[async] === 'function'
  if (!allowAsync && (protocol || asynchronous(value))) invalid('value', value, false)
  if (protocol) yield* flattenAsync(value[async](), allowAsync, state)
  else if (typeof value === 'object' && typeof value?.[sync] === 'function') {
    yield* flattenAsync(value[sync](), allowAsync, state)
  } else if (asynchronous(value)) {
    for await (const item of read(value, state)) yield* flattenAsync(item.value, true, state)
  } else if (iterable(value)) {
    for (const item of value) yield* flattenAsync(item, allowAsync, state)
  } else invalid('value', value, true)
}

async function* normalize(source, state) {
  check(state)
  const allowAsync = asynchronous(source)
  const input = allowAsync ? read(source, state) : groups(source)
  for await (const group of input) {
    check(state)
    if (group.bytes || batch(group.value)) {
      yield* batches(group.bytes ?? group.value)
      continue
    }
    let items = []
    for await (const value of flattenAsync(group.value, allowAsync, state)) {
      items.push(value)
      if (items.length === batchSize) {
        yield items
        items = []
      }
    }
    if (items.length) yield items
  }
}

async function* converted(result, state) {
  const source = from(await waiting(state, result))
  for await (const item of read(source, state)) yield item.value
}

export function from(input) {
  if (isBatchIterator(input)) return input
  const direct = immediate(input)
  if (direct) {
    return {
      __proto__: null,
      async *[Symbol.asyncIterator]() { yield* direct() },
    }
  }
  if (typeof input[async] === 'function') {
    const result = input[async]()
    if (isBatchIterator(result)) return result
    if (result instanceof Promise) result.catch(() => {})
    return { __proto__: null, [Symbol.asyncIterator]: () => interruptible(state => converted(result, state)) }
  }
  if (typeof input[sync] === 'function') return from(input[sync]())
  if (!iterable(input) && !asynchronous(input)) invalid('input', input, true)
  return interruptible(state => normalize(input, state))
}

function validateSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
}

function range(name, expected, value) {
  throw Object.assign(new RangeError('The value of "' + name + '" is out of range. It must be ' +
    expected + '. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
}

function optionsFor(options, allowAsync) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
  const { limit, encoding } = options
  if (limit !== undefined) {
    if (typeof limit !== 'number') invalidArgumentType('options.limit', 'of type number', limit)
    if (!Number.isInteger(limit)) range('options.limit', 'an integer', limit)
    if (!Number.isSafeInteger(limit) || limit < 0) range('options.limit', '>= 0 && <= 9007199254740991', limit)
  }
  if (encoding !== undefined) {
    if (typeof encoding !== 'string') invalidArgumentType('options.encoding', 'of type string', encoding)
    try {
      new TextDecoder(encoding)
    } catch {
      throw Object.assign(new RangeError("The property 'options.encoding' is invalid. Received " +
        inspect(encoding)), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  }
  const signal = allowAsync ? options.signal : undefined
  validateSignal(signal)
  return { limit, encoding, signal }
}

const [bufferOf, offsetOf, byteLength] = views[0]
const detached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get

function extent(buffer) {
  try {
    return lengths[0].call(buffer)
  } catch {
    return lengths[1].call(buffer)
  }
}

function shared(buffer) {
  if (lengths.length < 2) return false
  try {
    lengths[1].call(buffer)
    return true
  } catch {
    return false
  }
}

// 记录窗口而不复制内容。后续步骤可以改写字节，但不可在接收后悄悄改变底层存储的大小或归属。
function collect({ limit, encoding }, kind) {
  const entries = []
  let total = 0
  function add(chunks) {
    for (const part of chunks) {
      const buffer = bufferOf.call(part)
      const size = byteLength.call(part)
      const transferable = !shared(buffer)
      entries.push({
        part, buffer, size, extent: extent(buffer), offset: offsetOf.call(part),
        detached: transferable && detached?.call(buffer), transferable,
      })
      total += size
      if (limit !== undefined && total > limit) range('totalBytes', '<= ' + limit, total)
    }
  }
  function finish() {
    for (const entry of entries) {
      const { part, buffer, size, offset, transferable } = entry
      if (bufferOf.call(part) !== buffer || byteLength.call(part) !== size || offsetOf.call(part) !== offset ||
          extent(buffer) !== entry.extent || transferable && detached?.call(buffer) !== entry.detached) {
        throw Object.assign(new TypeError('Invalid state: Byte view was resized or detached after being accepted'), {
          code: 'ERR_INVALID_STATE',
        })
      }
    }
    if (kind === 'array') return entries.map(item => item.part)
    let output
    const single = entries.length === 1 && entries[0]
    if (single && single.transferable && !single.offset && single.size === single.extent) {
      output = single.part
    } else {
      output = new Uint8Array(total)
      let cursor = 0
      for (const { part, size } of entries) {
        output.set(part, cursor)
        cursor += size
      }
    }
    if (kind === 'buffer') return bufferOf.call(output)
    if (kind === 'text') return new TextDecoder(encoding ?? 'utf-8', { fatal: true }).decode(output)
    return output
  }
  return { add, finish }
}

async function* abortable(source, signal) {
  const iterator = source[Symbol.asyncIterator]()
  let done = false
  try {
    while (!done) {
      signal.throwIfAborted()
      const result = Promise.withResolvers()
      const stop = () => result.reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      let item
      try {
        Promise.resolve(iterator.next()).then(result.resolve, result.reject)
        item = await result.promise
      } finally {
        signal.removeEventListener('abort', stop)
      }
      signal.throwIfAborted()
      done = !!item.done
      if (!done) yield item.value
    }
  } finally {
    if (!done) {
      if (signal.aborted) Promise.resolve().then(() => iterator.return?.()).catch(() => {})
      else await iterator.return?.()
    }
  }
}

function consumeSync(source, options, kind) {
  const sink = collect(optionsFor(options, false), kind)
  for (const chunks of fromSync(source)) sink.add(chunks)
  return sink.finish()
}

async function consume(source, options, kind) {
  const settings = optionsFor(options, true)
  const { signal } = settings
  signal?.throwIfAborted()
  const sink = collect(settings, kind)
  const input = from(source)
  for await (const pieces of signal ? abortable(input, signal) : input) {
    signal?.throwIfAborted()
    sink.add(pieces)
  }
  return sink.finish()
}

export function arraySync(source, options = {}) {
  return consumeSync(source, options, 'array')
}
export function bytesSync(source, options = {}) {
  return consumeSync(source, options, 'bytes')
}
export function textSync(source, options = {}) {
  return consumeSync(source, options, 'text')
}
export function arrayBufferSync(source, options = {}) {
  return consumeSync(source, options, 'buffer')
}
export async function array(source, options = {}) {
  return consume(source, options, 'array')
}
export async function bytes(source, options = {}) {
  return consume(source, options, 'bytes')
}
export async function text(source, options = {}) {
  return consume(source, options, 'text')
}
export async function arrayBuffer(source, options = {}) {
  return consume(source, options, 'buffer')
}

function isOptions(value) {
  return value !== null && typeof value === 'object' && !ArrayBuffer.isView(value) &&
    typeof value[sync] !== 'function' && typeof value[async] !== 'function' &&
    !iterable(value) && !asynchronous(value) && !chunk(value)
}

// 每个来源最多有一次在途拉取，按就绪顺序交付。调用方接走一批后才补拉该来源。
async function* combined(inputs, signal) {
  const cursors = inputs.map(source => source[Symbol.asyncIterator]())
  const ready = []
  const busy = new Set()
  let remaining = cursors.length
  let wake
  let stopped = false
  let primary
  const notify = () => wake?.()
  const record = (cursor, item) => {
    busy.delete(cursor)
    if (stopped) return
    if (item.done) remaining--
    else ready.push({ cursor, ...item })
    notify()
  }
  function pull(cursor) {
    busy.add(cursor)
    cursor.next().then(item => record(cursor, item), error => record(cursor, { error }))
  }
  signal?.addEventListener('abort', notify, { once: true })
  try {
    cursors.forEach(pull)
    while (remaining || ready.length) {
      signal?.throwIfAborted()
      if (!ready.length) {
        await new Promise(resolve => { wake = resolve })
        wake = undefined
        continue
      }
      const item = ready.shift()
      if ('error' in item) throw item.error
      yield item.value
      pull(item.cursor)
    }
  } catch (error) {
    primary = { error }
  } finally {
    stopped = true
    signal?.removeEventListener('abort', notify)
    let cleanup
    await Promise.all(cursors.map(async cursor => {
      try {
        const closing = cursor.return?.()
        if (busy.has(cursor)) Promise.resolve(closing).catch(() => {})
        else await closing
      } catch (error) {
        cleanup ??= { error }
      }
    }))
    if (primary && cleanup) throw new SuppressedError(primary.error, cleanup.error)
    if (primary || cleanup) throw (primary ?? cleanup).error
  }
}

export function merge(...sources) {
  const settings = isOptions(sources.at(-1)) ? sources.pop() : undefined
  validateSignal(settings?.signal)
  const inputs = sources.map(from)
  return {
    __proto__: null,
    async *[Symbol.asyncIterator]() {
      const signal = settings?.signal
      signal?.throwIfAborted()
      if (inputs.length === 1) {
        if (!signal) yield* inputs[0]
        else if (asynchronous(sources[0])) yield* from(abortable(sources[0], signal))
        else yield* abortable(inputs[0], signal)
      } else if (inputs.length) yield* combined(inputs, signal)
    },
  }
}
