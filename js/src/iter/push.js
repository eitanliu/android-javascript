import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from '../platform-operations'
import { pull } from './pipeline'

const drain = Symbol.for('Stream.drainableProtocol')
const policies = ['strict', 'unbounded', 'drop-oldest', 'drop-newest']
let encoder
const done = () => ({ __proto__: null, value: undefined, done: true })
const result = value => ({ __proto__: null, done: false, value })
const invalid = (message, Type = TypeError) => failure(Type, 'ERR_INVALID_STATE', 'Invalid state: ' + message)

export function ondrain(drainable) {
  const method = drainable?.[drain]
  return typeof method === 'function' ? Reflect.apply(method, drainable, []) : null
}

function checkSignal(options) {
  const signal = options?.signal
  if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  return signal
}

function subscribe(signal, action) {
  if (!signal) return
  if (signal.aborted) {
    action(signal.reason)
    return
  }
  const listener = () => action(signal.reason)
  signal.addEventListener('abort', listener, { once: true })
  return () => signal.removeEventListener('abort', listener)
}

function limits({ budget = 16384, backpressure = 'strict' }) {
  if (typeof budget !== 'number') invalidArgumentType('options.budget', 'of type number', budget)
  if (!Number.isSafeInteger(budget) || budget < 16384) {
    const range = Number.isInteger(budget) ? '>= 16384 && <= 9007199254740991' : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "options.budget" is out of range. It must be ' +
      range + '. Received ' + inspect(budget))
  }
  if (!policies.includes(backpressure)) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.backpressure' must be one of: " +
      policies.map(value => inspect(value)).join(', ') + '. Received ' + inspect(backpressure))
  }
  return { budget, backpressure }
}

// 一次 writev 是一次写入。先读取并验证全部元素，再依据可能已被 getter 改变的当前状态决定是否接收。
export function batch(chunks) {
  if (!Array.isArray(chunks)) invalidArgumentType('chunks', 'an instance of Array', chunks)
  const bytes = []
  const lengths = []
  let size = 0
  const count = chunks.length
  for (let i = 0; i < count; i++) {
    const chunk = chunks[i]
    const value = typeof chunk === 'string' ? (encoder ??= new TextEncoder()).encode(chunk) : chunk
    if (!(value instanceof Uint8Array)) invalidArgumentType('chunk', 'of type string or an instance of Uint8Array', value)
    bytes.push(value)
    const length = value.byteLength
    lengths.push(length)
    size += length
  }
  return { bytes, lengths, size }
}

export function changed(entry) {
  return entry.bytes.some((view, index) => view.byteLength !== entry.lengths[index])
}

export function resized() {
  return invalid('Byte view was resized or detached after being accepted')
}

class Channel {
  state = 'open'
  buffered = []
  size = 0
  total = 0
  reads = []
  writes = []
  drains = []

  constructor({ budget, backpressure }) {
    this.budget = budget
    this.policy = backpressure
  }

  get canWrite() {
    return this.state === 'open' ? this.size < this.budget : null
  }

  wait() {
    if (this.canWrite === null) return null
    if (this.canWrite) return Promise.resolve(true)
    const pending = Promise.withResolvers()
    this.drains.push(pending)
    return pending.promise
  }

  notify() {
    if (this.canWrite === false) return
    for (const waiter of this.drains.splice(0)) {
      if (this.state === 'failed') waiter.reject(this.reason)
      else waiter.resolve(this.state === 'open')
    }
  }

  // 预算按已接收的字节计算，允许最后一批跨越阈值。丢弃策略仍按生产者提交的字节计数。
  accept(entry) {
    if (!entry.size) return true
    if (this.size >= this.budget) {
      if (this.policy === 'drop-newest') {
        this.total += entry.size
        return true
      }
      if (this.policy !== 'drop-oldest') return false
      while (this.size >= this.budget) this.size -= this.buffered.shift().size
    }
    this.total += entry.size
    if (this.reads.length) this.reads.shift().resolve(result(entry.bytes))
    else {
      this.buffered.push(entry)
      this.size += entry.size
    }
    return true
  }

  submit(entry, sync, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.state !== 'open') {
      if (sync) return false
      return Promise.reject(this.state === 'failed' || this.state === 'returned' ? this.reason : invalid('Writer is ' + this.state))
    }
    if (this.accept(entry)) {
      this.notify()
      return sync ? true : Promise.resolve()
    }
    if (sync) return false
    if (this.policy === 'strict' && this.writes.length) {
      return Promise.reject(invalid('Backpressure violation: too many pending writes. Await each write() call to respect backpressure.', RangeError))
    }
    return this.enqueue(entry, signal)
  }

  // 可立即写入时直接返回已兑现的 Promise。排队写入则要等出队，容量通知先于排队写入的回调。
  async enqueue(entry, signal) {
    const pending = Promise.withResolvers()
    pending.batch = entry
    this.writes.push(pending)
    pending.remove = subscribe(signal, reason => {
      const index = this.writes.indexOf(pending)
      if (index < 0) return
      this.writes.splice(index, 1)
      pending.reject(reason)
    })
    return pending.promise
  }

  async read() {
    // 写入端失败时，已接收的批次先交付给消费者，再由下一次读取报告失败。
    if (this.state === 'failed' && !this.size) return Promise.reject(this.reason)
    if (this.size) {
      const chunks = []
      for (const entry of this.buffered) {
        if (changed(entry)) {
          const error = resized()
          this.stop('failed', error)
          return Promise.reject(error)
        }
        for (const view of entry.bytes) chunks.push(view)
      }
      this.buffered.length = 0
      this.size = 0
      while (this.writes.length && this.size < this.budget) {
        const pending = this.writes.shift()
        pending.remove?.()
        if (changed(pending.batch)) {
          pending.reject(resized())
          continue
        }
        this.accept(pending.batch)
        pending.resolve()
      }
      this.notify()
      return Promise.resolve(result(chunks))
    }
    if (this.state === 'closing') this.stop('closed')
    if (this.state !== 'open') return Promise.resolve(done())
    const pending = Promise.withResolvers()
    this.reads.push(pending)
    const next = await pending.promise
    return Promise.resolve(next)
  }

  finish() {
    if (this.state === 'open') {
      if (this.size) {
        this.state = 'closing'
        this.notify()
      } else this.stop('closed')
    }
    return this.state === 'closed' ? this.total : -1
  }

  end(signal) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.finish() >= 0) return Promise.resolve(this.total)
    if (this.state !== 'closing') return Promise.reject(this.reason)
    const pending = this.ending ??= Promise.withResolvers()
    if (!signal) return pending.promise
    const wait = Promise.withResolvers()
    const remove = subscribe(signal, wait.reject)
    pending.promise.then(value => {
      remove?.()
      wait.resolve(value)
    }, error => {
      remove?.()
      wait.reject(error)
    })
    return wait.promise
  }

  stop(state, reason, keepBuffered = false) {
    if (this.state !== 'open' && this.state !== 'closing') return
    this.state = state
    this.reason = reason
    if (!keepBuffered) {
      this.buffered.length = 0
      this.size = 0
    }
    this.cleanup?.()
    this.notify()
    for (const request of this.reads.splice(0)) {
      if (state === 'failed') request.reject(reason)
      else request.resolve(done())
    }
    for (const pending of this.writes.splice(0)) {
      pending.remove?.()
      pending.reject(reason)
    }
    if (state === 'closed') this.ending?.resolve(this.total)
    else this.ending?.reject(reason)
  }

  cancel() {
    this.stop('returned', invalid('Stream closed by consumer'))
  }

  [Symbol.asyncIterator]() {
    let finished = false
    return {
      __proto__: null,
      next: () => finished ? Promise.resolve(done()) : this.read(),
      return: () => {
        finished = true
        this.cancel()
        return Promise.resolve(done())
      },
      throw: reason => {
        this.stop('failed', reason)
        return Promise.reject(reason)
      },
    }
  }
}

class PushWriter {
  #channel
  constructor(channel) {
    this.#channel = channel
  }
  get canWrite() {
    return this.#channel.canWrite
  }
  write(chunk, options) {
    const signal = checkSignal(options)
    return this.#channel.submit(batch([chunk]), false, signal)
  }
  writev(chunks, options) {
    if (!Array.isArray(chunks)) invalidArgumentType('chunks', 'an instance of Array', chunks)
    const signal = checkSignal(options)
    return this.#channel.submit(batch(chunks), false, signal)
  }
  writeSync(chunk) {
    return this.#channel.submit(batch([chunk]), true)
  }
  writevSync(chunks) {
    return this.#channel.submit(batch(chunks), true)
  }
  end(options) {
    return this.#channel.end(checkSignal(options))
  }
  endSync() {
    return this.#channel.finish()
  }
  fail(reason) {
    this.#channel.stop('failed', reason === undefined ? invalid('Failed', Error) : reason, true)
  }
  [drain]() {
    return this.#channel.wait()
  }
  [Symbol.dispose]() {
    this.fail()
  }
  [Symbol.asyncDispose]() {
    if (this.#channel.state === 'closing') return this.#channel.end()
    if (this.#channel.state === 'open') this.fail()
    return Promise.resolve()
  }
}
Object.defineProperty(PushWriter, 'name', { value: 'PushWriter' })

function reading(channel, transforms = []) {
  const stream = { __proto__: null, [Symbol.asyncIterator]: () => channel[Symbol.asyncIterator]() }
  if (!transforms.length) return stream
  const pipeline = pull(stream, ...transforms)
  return {
    __proto__: null,
    [Symbol.asyncIterator]() {
      const iterator = pipeline[Symbol.asyncIterator]()
      return {
        __proto__: null,
        next: () => iterator.next(),
        return() {
          channel.cancel()
          return iterator.return?.() ?? Promise.resolve(done())
        },
        throw(error) {
          channel.stop('failed', error)
          return iterator.throw?.(error) ?? Promise.reject(error)
        },
      }
    },
  }
}

export function push(...args) {
  const last = args.at(-1)
  const options = last && typeof last === 'object' && !('transform' in last) ? args.pop() : {}
  const channel = new Channel(limits(options))
  const signal = checkSignal(options)
  const readable = reading(channel, args)
  channel.cleanup = subscribe(signal, reason => channel.stop('failed', reason))
  return { __proto__: null, writer: new PushWriter(channel), readable }
}

function endpoint(outgoing, incoming) {
  const writer = new PushWriter(outgoing)
  let closing
  function close() {
    if (!closing) {
      const end = outgoing.end()
      incoming.cancel()
      closing = end.then(() => {}, error => {
        if (outgoing.state !== 'returned') throw error
      })
    }
    return closing
  }
  return { __proto__: null, writer, readable: reading(incoming), close, [Symbol.asyncDispose]: close }
}

export function duplex(options = {}) {
  function validate(value, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalidArgumentType(name, 'of type object', value)
  }
  validate(options, 'options')
  const signal = checkSignal(options)
  function direction(name) {
    const side = options[name]
    if (side !== undefined) validate(side, 'options.' + name)
    return new Channel(limits({
      budget: side?.budget ?? options.budget,
      backpressure: side?.backpressure ?? options.backpressure,
    }))
  }
  const a = direction('a')
  const b = direction('b')
  const remove = subscribe(signal, error => {
    a.stop('failed', error)
    b.stop('failed', error)
  })
  let active = 2
  a.cleanup = b.cleanup = () => {
    if (!--active) remove?.()
  }
  return [endpoint(a, b), endpoint(b, a)]
}
