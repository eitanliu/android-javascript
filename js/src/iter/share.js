import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from '../platform-operations'
import { addAbortListener } from '../event-target'
import { constructorNames } from '../properties'
import { from, fromSync } from './source'
import { pull, pullSync } from './pipeline'
import { batch, changed, resized } from './push'

const asyncKey = Symbol.asyncIterator
const syncKey = Symbol.iterator
const asyncProtocol = Symbol.for('Stream.shareProtocol')
const syncProtocol = Symbol.for('Stream.shareSyncProtocol')
const modes = ['strict', 'unbounded', 'drop-oldest', 'drop-newest']

function result(value) {
  return { __proto__: null, done: value === undefined, value }
}

function validateSignal(signal) {
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
}

function config(options, sync) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
  const { budget = 65536, backpressure = 'strict' } = options
  if (typeof budget !== 'number') invalidArgumentType('options.budget', 'of type number', budget)
  if (!Number.isSafeInteger(budget) || budget < 16384) {
    const expected = Number.isInteger(budget) ? '>= 16384 && <= 9007199254740991' : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "options.budget" is out of range. It must be ' + expected + '. Received ' + inspect(budget))
  }
  if (!modes.includes(backpressure) || sync && ['unbounded', 'drop-newest'].includes(backpressure)) {
    const message = modes.includes(backpressure) ? backpressure + ' is not supported by shareSync()' :
      "must be one of: 'strict', 'unbounded', 'drop-oldest', 'drop-newest'"
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The property 'options.backpressure' " + message + '. Received ' + inspect(backpressure))
  }
  if (!sync) validateSignal(options.signal)
  return { budget, backpressure }
}

// 每个读者只保留一个游标。读者离开后若已无人订阅，未读批次留给下一位读者。
class SharedBuffer {
  readers = new Set()
  batches = new Map()
  bytes = 0
  start = 0
  end = 0
  reading = false
  finished = false
  cancelled = false
  dropping = false

  constructor(input, options, sync) {
    const source = sync ? fromSync(input) : from(input)
    const { budget, backpressure } = config(options, sync)
    this.limit = budget
    this.policy = backpressure
    this.sync = sync
    this.source = source[sync ? syncKey : asyncKey]()
    const signal = !sync && options.signal
    if (signal?.aborted) this.cancel(signal.reason)
    else if (signal) this.listener = addAbortListener(signal, () => this.cancel(signal.reason))
  }

  notify() {
    this.changed?.resolve()
    this.changed = undefined
  }

  trim(index) {
    while (this.start < index) {
      const entry = this.batches.get(this.start)
      this.batches.delete(this.start++)
      this.bytes -= entry.size
    }
    if (this.bytes < this.limit) this.dropping = false
    this.notify()
  }

  compact() {
    if (!this.readers.size) return this.notify()
    let first = this.end
    for (const reader of this.readers) first = Math.min(first, reader.index)
    if (first > this.start) this.trim(first)
  }

  detach(reader) {
    reader.listener?.[Symbol.dispose]()
    if (this.readers.delete(reader)) this.compact()
    this.releaseSignal()
    this.notify()
    return result()
  }

  // 上游结束之后慢读者仍可收到取消。等最后一个读者也离开才移除工厂信号。
  releaseSignal() {
    if (this.finished && !this.readers.size) {
      this.listener?.[Symbol.dispose]()
      this.listener = undefined
    }
  }

  cancel(reason) {
    if (this.cancelled) return
    this.cancelled = true
    this.reason = reason
    this.listener?.[Symbol.dispose]()
    for (const reader of this.readers) reader.listener?.[Symbol.dispose]()
    this.readers.clear()
    this.trim(this.end)
    if (!this.finished) {
      try {
        const closing = this.source.return?.()
        if (!this.sync) Promise.resolve(closing).catch(() => {})
      } catch {
        // 同步取消不返回 Promise，不用清理异常替换调用方提供的取消原因。
      }
    }
  }

  accept(step) {
    if (this.cancelled) return
    if (step.done) {
      this.finished = true
      this.releaseSignal()
    } else if (this.bytes >= this.limit && this.policy === 'drop-newest') {
      this.dropping = true
    } else {
      if (this.policy === 'drop-oldest') {
        while (this.bytes >= this.limit) this.trim(this.start + 1)
      }
      const entry = batch(step.value)
      this.batches.set(this.end++, entry)
      this.bytes += entry.size
    }
  }

  fail(reason) {
    this.finished = true
    this.releaseSignal()
    this.error = reason instanceof Error ? reason : failure(Error, 'ERR_OPERATION_FAILED', 'Operation failed: ' + String(reason))
  }

  take(reader) {
    if (reader.closed) return result()
    if (reader.aborted || this.cancelled) {
      const reason = reader.aborted ? reader.reason : this.reason
      this.detach(reader)
      if (reason !== undefined) throw reason
      return result()
    }
    reader.index = Math.max(reader.index, this.start)
    if (reader.index < this.end) {
      const entry = this.batches.get(reader.index++)
      if (changed(entry)) {
        const error = resized()
        this.cancel(error)
        throw error
      }
      this.compact()
      return result(entry.bytes)
    }
    if (this.finished) {
      this.detach(reader)
      if (this.error) throw this.error
      return result()
    }
    if (this.bytes >= this.limit && this.policy === 'strict') {
      reader.closed = true
      this.detach(reader)
      throw failure(RangeError, 'ERR_OUT_OF_RANGE',
        'The value of "buffered bytes" is out of range. It must be < ' + this.limit + '. Received ' + this.bytes)
    }
  }

  nextSync(reader) {
    for (;;) {
      const entry = this.take(reader)
      if (entry) return entry
      if (this.reading) throw failure(Error, 'ERR_INVALID_STATE', 'Invalid state: Re-entrant source read')
      this.reading = true
      try {
        this.accept(this.source.next())
      } catch (error) {
        this.fail(error)
      } finally {
        this.reading = false
      }
    }
  }

  async read() {
    this.reading = true
    try {
      this.accept(await this.source.next())
    } catch (error) {
      this.fail(error)
    } finally {
      this.reading = false
      this.notify()
    }
  }

  async next(reader) {
    for (;;) {
      const entry = this.take(reader)
      if (entry) return entry
      // 等待共享状态而非直接等待上游，取消可立刻释放挂起的读取。
      const wait = this.changed ??= Promise.withResolvers()
      if (!this.reading && !this.dropping && (this.policy !== 'unbounded' || this.bytes < this.limit)) this.read()
      await wait.promise
    }
  }

  subscribe(args) {
    let signal
    const options = args.at(-1)
    if (!this.sync && options && typeof options === 'object' && typeof options.transform !== 'function') {
      signal = options.signal
      validateSignal(signal)
      if (args.length === 1) args.pop()
    }
    const reader = { index: this.start, closed: false }
    const close = () => {
      reader.closed = true
      return this.detach(reader)
    }
    const stop = () => {
      reader.aborted = true
      reader.reason = signal.reason
      this.detach(reader)
    }
    const key = this.sync ? syncKey : asyncKey
    const next = this.sync ? () => this.nextSync(reader) : () => this.next(reader)
    const finish = this.sync ? close : async () => close()
    const input = { __proto__: null, [key]: () => ({ __proto__: null, next, return: finish, throw: finish }) }
    const transformed = args.length ? (this.sync ? pullSync : pull)(input, ...args) : null
    if (signal?.aborted) stop()
    else {
      this.readers.add(reader)
      if (signal) reader.listener = addAbortListener(signal, stop)
    }
    if (!transformed) return input
    // 转换管线只在第一次 next 时向源取迭代器，提前 return 也要解除已经登记的读者。
    return {
      __proto__: null,
      [key]() {
        const output = transformed[key]()
        return {
          __proto__: null,
          next: (...values) => output.next(...values),
          return(value) {
            close()
            return output.return(value)
          },
          throw(error) {
            close()
            return output.throw(error)
          },
        }
      },
    }
  }
}

class ShareImpl {
  #buffer
  constructor(input, options) { this.#buffer = new SharedBuffer(input, options, false) }
  get consumerCount() { return this.#buffer.readers.size }
  pull(...args) { return this.#buffer.subscribe(args) }
  cancel(reason) { this.#buffer.cancel(reason) }
  [Symbol.dispose]() { this.cancel() }
}

class SyncShareImpl {
  #buffer
  constructor(input, options) { this.#buffer = new SharedBuffer(input, options, true) }
  get consumerCount() { return this.#buffer.readers.size }
  pull(...args) { return this.#buffer.subscribe(args) }
  cancel(reason) { this.#buffer.cancel(reason) }
  [Symbol.dispose]() { this.cancel() }
}

constructorNames({ ShareImpl, SyncShareImpl })

export function share(source, options = {}) {
  return new ShareImpl(source, options)
}

export function shareSync(source, options = {}) {
  return new SyncShareImpl(source, options)
}

function convert(input, options, key, create) {
  if (input && typeof input === 'object') {
    if (typeof input[key] === 'function') {
      const value = input[key](options)
      if (value && typeof value === 'object') return value
      throw failure(TypeError, 'ERR_INVALID_RETURN_VALUE',
        'Expected an object to be returned from the "[Symbol.for(\'' + Symbol.keyFor(key) + '\')]" function but got ' + inspect(value) + '.')
    }
    if (typeof input[syncKey] === 'function' || key === asyncProtocol && typeof input[asyncKey] === 'function') {
      return create(input, options)
    }
  }
  const expected = key === asyncProtocol ? 'an instance of Shareable, AsyncIterable, or Iterable' : 'an instance of SyncShareable or Iterable'
  invalidArgumentType('input', expected, input)
}

export const Share = {
  __proto__: null,
  from(input, options) { return convert(input, options, asyncProtocol, share) },
}
export const SyncShare = {
  __proto__: null,
  fromSync(input, options) { return convert(input, options, syncProtocol, shareSync) },
}
