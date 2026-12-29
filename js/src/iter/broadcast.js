import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from '../platform-operations'
import { addAbortListener } from '../event-target'
import { constructorNames } from '../properties'
import { from as normalize } from './source'
import { pull } from './pipeline'
import { batch, changed, resized } from './push'

const protocol = Symbol.for('Stream.broadcastProtocol')
const drain = Symbol.for('Stream.drainableProtocol')
const key = Symbol.asyncIterator
const policies = ['strict', 'unbounded', 'drop-oldest', 'drop-newest']

function stateError(message) {
  return failure(TypeError, 'ERR_INVALID_STATE', 'Invalid state: ' + message)
}

function signalOf(options) {
  const signal = options?.signal
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  return signal
}

function step(value) {
  return { __proto__: null, done: value === undefined, value }
}

// 写入和结束可分别中止。取消等待结束不撤销已经提交的写入或结束请求。
function waiter(set, signal, data, removed) {
  const pending = Promise.withResolvers()
  const entry = { ...pending, data }
  set.add(entry)
  if (signal) {
    entry.registration = addAbortListener(signal, () => {
      if (!set.delete(entry)) return
      entry.reject(signal.reason)
      removed()
    })
  }
  return pending.promise
}

function settle(set, value, reject = false) {
  for (const task of set) {
    task.registration?.[Symbol.dispose]()
    if (reject) task.reject(value)
    else task.resolve(value)
  }
  set.clear()
}

// 读者保留独立游标，消息按写入批次保留。最后一名读者离开时未消费的批次仍可由新订阅者接收。
class Channel {
  readers = new Set()
  entries = new Map()
  pending = new Set()
  drains = new Set()
  ends = new Set()
  first = 0
  last = 0
  buffered = 0
  written = 0
  closing = false
  finished = false
  stopped = false
  failed = false

  constructor(options) {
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
    if (!policies.includes(backpressure)) {
      throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
        "The property 'options.backpressure' must be one of: 'strict', 'unbounded', 'drop-oldest', 'drop-newest'. Received " + inspect(backpressure))
    }
    this.budget = budget
    this.policy = backpressure
    const signal = signalOf(options)
    if (signal?.aborted) this.stop(signal.reason)
    else if (signal) this.registration = addAbortListener(signal, () => this.stop(signal.reason))
  }

  get capacity() {
    return this.closing ? null : this.buffered < this.budget
  }

  discard() {
    this.buffered -= this.entries.get(this.first).size
    this.entries.delete(this.first++)
  }

  trim() {
    if (!this.readers.size) return
    let position = this.last
    for (const reader of this.readers) position = Math.min(position, reader.index)
    while (this.first < position) this.discard()
  }

  append(data) {
    this.written += data.size
    if (!data.size || (this.buffered >= this.budget && this.policy === 'drop-newest')) return
    if (this.policy === 'drop-oldest') {
      while (this.buffered >= this.budget) this.discard()
    }
    this.entries.set(this.last++, data)
    this.buffered += data.size
  }

  // 先清理读者的等待队列再通知结束。next 挂起期间 return 必须同时释放这两个引用。
  detach(reader, reason) {
    reader.registration?.[Symbol.dispose]()
    reader.closed = true
    reader.reason = reason
    this.readers.delete(reader)
    for (const wait of reader.queue) {
      if (reason !== undefined) wait.reject(reason)
      else wait.resolve(step())
    }
    reader.queue.length = 0
  }

  advance() {
    for (;;) {
      for (const reader of this.readers) {
        reader.index = Math.max(reader.index, this.first)
        while (reader.queue.length && reader.index < this.last) {
          const entry = this.entries.get(reader.index++)
          if (changed(entry)) return this.stop(resized(), true)
          reader.queue.shift().resolve(step(entry.bytes))
        }
        if (reader.queue.length && this.closing && !this.pending.size) this.detach(reader)
      }
      this.trim()
      if (this.buffered >= this.budget || !this.pending.size) break
      const task = this.pending.values().next().value
      this.pending.delete(task)
      task.registration?.[Symbol.dispose]()
      // 尚未入队的写入可以单独拒绝，不应终止其他写入或延迟已请求的结束。
      if (changed(task.data)) {
        task.reject(resized())
        continue
      }
      this.append(task.data)
      task.resolve()
    }
    if (this.capacity) settle(this.drains, true)
    if (this.closing && !this.pending.size && !this.readers.size) {
      this.finished = true
      this.registration?.[Symbol.dispose]()
      settle(this.ends, this.written)
    }
  }

  write(data, sync, signal) {
    if (this.closing) {
      if (sync) return false
      return Promise.reject(this.failed ? this.reason : stateError('Writer is closed'))
    }
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (data.size && !this.capacity && (this.policy === 'strict' || this.policy === 'unbounded')) {
      if (sync) return false
      if (this.policy === 'strict' && this.pending.size) {
        return Promise.reject(failure(RangeError, 'ERR_INVALID_STATE',
          'Invalid state: Backpressure violation: too many pending writes. Await each write() call to respect backpressure.'))
      }
      return waiter(this.pending, signal, data, () => this.advance())
    }
    this.append(data)
    this.advance()
    return sync ? true : Promise.resolve()
  }

  end(sync, signal) {
    if (this.failed) return sync ? -1 : Promise.reject(this.reason)
    if (this.finished) return sync ? this.written : Promise.resolve(this.written)
    if (signal?.aborted) return Promise.reject(signal.reason)
    this.closing = true
    settle(this.drains, false)
    this.advance()
    if (sync) return this.finished ? this.written : -1
    if (this.finished) return Promise.resolve(this.written)
    if (signal) return waiter(this.ends, signal, undefined, () => {})
    return this.ending ??= waiter(this.ends)
  }

  stop(reason, failed = false) {
    if (this.stopped) return
    this.stopped = this.closing = true
    this.failed = failed
    this.finished = !failed
    this.reason = reason
    this.registration?.[Symbol.dispose]()
    for (const reader of this.readers) this.detach(reader, reason)
    this.entries.clear()
    this.first = this.last
    this.buffered = 0
    settle(this.pending, failed ? reason : new DOMException('Aborted', 'AbortError'), true)
    settle(this.drains, failed ? reason : false, failed)
    settle(this.ends, failed ? reason : this.written, failed)
    if (this.source) Promise.resolve(this.source.return?.()).catch(() => {})
  }

  subscribe(args) {
    const options = args.at(-1)
    let signal
    if (options && typeof options === 'object' && typeof options.transform !== 'function') {
      signal = signalOf(options)
      if (args.length === 1) args.pop()
    }
    const reader = { index: this.first, queue: [] }
    const next = () => {
      if (reader.closed) return reader.reason === undefined ? Promise.resolve(step()) : Promise.reject(reader.reason)
      if (this.stopped) {
        this.detach(reader, this.reason)
        return this.reason === undefined ? Promise.resolve(step()) : Promise.reject(this.reason)
      }
      const waiting = Promise.withResolvers()
      reader.queue.push(waiting)
      this.advance()
      return waiting.promise
    }
    const close = async () => {
      this.detach(reader)
      this.advance()
      return step()
    }
    const input = { __proto__: null, [key]: () => ({ __proto__: null, next, return: close, throw: close }) }
    const output = args.length ? pull(input, ...args) : null
    if (signal?.aborted) this.detach(reader, signal.reason)
    else {
      this.readers.add(reader)
      if (signal) reader.registration = addAbortListener(signal, () => {
        this.detach(reader, signal.reason)
        this.advance()
      })
    }
    if (!output) return input
    return {
      __proto__: null,
      [key]() {
        const iter = output[key]()
        return {
          __proto__: null,
          next: (...values) => iter.next(...values),
          return(value) { close(); return iter.return(value) },
          throw(error) { close(); return iter.throw(error) },
        }
      },
    }
  }
}

class BroadcastWriter {
  #channel
  constructor(channel) { this.#channel = channel }
  get canWrite() { return this.#channel.capacity }
  // 写入端已结束时不访问块内容。信号或背压使异步写入走等待路径，转换失败也以拒绝交付。
  #submit(chunks, sync, signal) {
    const channel = this.#channel
    if (channel.closing) return sync ? false : Promise.reject(channel.failed ? channel.reason : stateError('Writer is closed'))
    if (signal?.aborted) return Promise.reject(signal.reason)
    const immediate = sync || (!signal && channel.capacity)
    let data
    try {
      data = batch(chunks)
    } catch (error) {
      if (immediate) throw error
      return Promise.reject(error)
    }
    return channel.write(data, sync, signal)
  }
  write(chunk, options) {
    return this.#submit([chunk], false, signalOf(options))
  }
  writev(chunks, options) {
    if (!Array.isArray(chunks)) invalidArgumentType('chunks', 'an instance of Array', chunks)
    return this.#submit(chunks, false, signalOf(options))
  }
  writeSync(chunk) {
    return this.#submit([chunk], true)
  }
  writevSync(chunks) {
    if (!Array.isArray(chunks)) invalidArgumentType('chunks', 'an instance of Array', chunks)
    return this.#submit(chunks, true)
  }
  end(options) { return this.#channel.end(false, signalOf(options)) }
  endSync() { return this.#channel.end(true) }
  fail(reason) {
    if (!this.#channel.finished) this.#channel.stop(reason ?? stateError('Failed'), true)
  }
  [drain]() {
    if (this.canWrite === null) return null
    if (this.canWrite) return Promise.resolve(true)
    return waiter(this.#channel.drains)
  }
  [Symbol.dispose]() { this.fail() }
  [Symbol.asyncDispose]() {
    const channel = this.#channel
    if (channel.closing && !channel.finished && !channel.failed) return channel.end(false)
    this.fail()
    return Promise.resolve()
  }
}

class BroadcastImpl {
  #channel
  constructor(channel) { this.#channel = channel }
  get backpressurePolicy() { return this.#channel.policy }
  get consumerCount() { return this.#channel.readers.size }
  push(...args) { return this.#channel.subscribe(args) }
  cancel(reason) { this.#channel.stop(reason) }
  [Symbol.dispose]() { this.cancel() }
}

constructorNames({ BroadcastImpl, BroadcastWriter })

function create(options, source) {
  const state = new Channel(options)
  const writer = new BroadcastWriter(state)
  if (source && !state.stopped) {
    state.source = source[key]()
    async function forward() {
      try {
        while (!state.stopped) {
          const entry = await state.source.next()
          if (state.stopped || entry.done) break
          await writer.writev(entry.value)
        }
        if (!state.stopped) await writer.end()
      } catch (error) {
        if (!state.stopped) writer.fail(error)
      } finally {
        state.source = undefined
      }
    }
    forward()
  }
  return { __proto__: null, writer, broadcast: new BroadcastImpl(state) }
}

export function broadcast(options = {}) {
  return create(options)
}

export const Broadcast = {
  __proto__: null,
  from(input, options) {
    if (typeof input?.[protocol] === 'function') {
      const value = input[protocol](options)
      if (value && typeof value === 'object') return value
      throw failure(TypeError, 'ERR_INVALID_RETURN_VALUE',
        'Expected an object to be returned from the "[Symbol.for(\'Stream.broadcastProtocol\')]" function but got ' + inspect(value) + '.')
    }
    return create(options ?? {}, normalize(input))
  },
}
