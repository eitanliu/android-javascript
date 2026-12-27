import { inspect } from 'node-inspect-extracted'
import { sessionBuiltin } from './bindings'
import { addAbortListener } from './event-target'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { timerPromises } from './timers'

const supported = ['setTimeout', 'setInterval', 'setImmediate', 'Date', 'scheduler.wait', 'AbortSignal.timeout']

function invalidState(message) {
  throw Object.assign(new Error('Invalid state: ' + message), { code: 'ERR_INVALID_STATE' })
}

function invalidValue(message) {
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
}

function checkTime(time) {
  if (time < 0) invalidValue("The argument 'time' " + time + ". Received 'positive integer'")
}

function mockDate(native, current) {
  if (native.isMock) invalidState('Date is already being mocked!')
  function VirtualDate(...args) {
    if (!new.target) return new native(current()).toString()
    return args.length ? new native(...args) : new native(current())
  }
  const { prototype, ...properties } = Object.getOwnPropertyDescriptors(native)
  Object.defineProperties(VirtualDate, properties)
  VirtualDate.prototype = prototype.value
  VirtualDate.now = Object.defineProperty(current, 'name', { value: 'now' })
  VirtualDate.toString = native.toString.bind(native)
  Object.defineProperty(VirtualDate.toString, 'name', { value: 'toString' })
  Object.defineProperty(VirtualDate, 'isMock', { value: true, enumerable: true })
  return VirtualDate
}

class Timeout {
  #cancel

  constructor(id, callback, runAt, interval, args, cancel) {
    Object.assign(this, { id, callback, runAt, interval, args })
    this.#cancel = cancel
  }

  hasRef() { return true }
  ref() { return this }
  unref() { return this }
  refresh() { return this }

  close() {
    this.#cancel(this)
    return this
  }

  [Symbol.dispose]() {
    this.#cancel(this)
  }
}

function precedes(a, b) {
  return (a.runAt - b.runAt || a.id - b.id) < 0
}

// 同一时刻按注册顺序执行。记录句柄在堆中的位置，允许回调清理自己或任意其他定时器。
class TimerQueue {
  heap = [undefined]

  #place(index, timer) {
    this.heap[index] = timer
    timer.priorityQueuePosition = index
  }

  #up(index, timer) {
    while (index > 1 && precedes(timer, this.heap[index >> 1])) {
      this.#place(index, this.heap[index >> 1])
      index >>= 1
    }
    this.#place(index, timer)
  }

  add(timer) {
    this.#up(this.heap.length, timer)
  }

  remove(timer) {
    let index = timer?.priorityQueuePosition
    if (!index || this.heap[index] !== timer) return false
    timer.priorityQueuePosition = undefined
    const last = this.heap.pop()
    if (last === timer) return true
    if (index > 1 && precedes(last, this.heap[index >> 1])) {
      this.#up(index, last)
      return true
    }
    while (index * 2 < this.heap.length) {
      let child = index * 2
      if (child + 1 < this.heap.length && precedes(this.heap[child + 1], this.heap[child])) child++
      if (!precedes(this.heap[child], last)) break
      this.#place(index, this.heap[child])
      index = child
    }
    this.#place(index, last)
    return true
  }
}

export class MockTimers {
  #queue = new TimerQueue()
  #restores = []
  #enabled = false
  #now = 0
  #id = 0

  #check() {
    if (!this.#enabled) invalidState('You should enable MockTimers first by calling the .enable function')
  }

  #replace(target, key, value) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    this.#restores.push(() => {
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else delete target[key]
    })
    target[key] = value
  }

  #clear = timer => {
    if (this.#queue.remove(timer)) timer.interval = undefined
  }

  #schedule(callback, delay, args, repeat = false) {
    if (delay > 2147483647) delay = 1
    const timer = new Timeout(++this.#id, callback, this.#now + delay, repeat ? delay : undefined, args, this.#clear)
    this.#queue.add(timer)
    return timer
  }

  async #wait(delay, value, options) {
    const signal = options?.signal
    const aborted = () => Object.assign(new Error('The operation was aborted'), {
      code: 'ABORT_ERR', name: 'AbortError', cause: signal.reason,
    })
    if (signal && typeof signal.aborted !== 'boolean') {
      invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
    }
    if (signal?.aborted) throw aborted()
    const pending = Promise.withResolvers()
    const listener = signal && addAbortListener(signal, () => pending.reject(aborted()))
    const timer = this.#schedule(pending.resolve, delay, [])
    try {
      await pending.promise
      return value
    } finally {
      listener?.[Symbol.dispose]()
      this.#clear(timer)
    }
  }

  #install(name) {
    if (name === 'Date') {
      this.#replace(globalThis, name, mockDate(Date, () => this.#now))
      return
    }
    if (name === 'scheduler.wait') {
      this.#replace(timerPromises.scheduler, 'wait', (delay, options) => this.#wait(delay, undefined, options))
      return
    }
    if (name === 'AbortSignal.timeout') {
      const timeout = delay => {
        if (typeof delay !== 'number') invalidArgumentType('delay', 'of type number', delay)
        if (!Number.isInteger(delay) || delay < 0 || delay > 0xffffffff) {
          const range = Number.isInteger(delay) ? '>= 0 && <= 4294967295' : 'an integer'
          const message = 'The value of "delay" is out of range. It must be ' + range + '. Received ' + inspect(delay)
          throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
        }
        const controller = new AbortController()
        this.#schedule(() => controller.abort(), delay, [])
        return controller.signal
      }
      this.#replace(AbortSignal, 'timeout', Object.defineProperty(timeout, 'name', { value: 'timeout' }))
      return
    }
    const immediate = name === 'setImmediate'
    const repeat = name === 'setInterval'
    const start = immediate ? (fn, ...args) => this.#schedule(fn, -1, args)
      : (fn, delay, ...args) => this.#schedule(fn, delay, args, repeat)
    const clear = 'clear' + name.slice(3)
    const cancel = timer => this.#clear(timer)
    const timers = sessionBuiltin('node:timers')
    // 替身仍不可构造。模拟时钟下模块与全局的 setImmediate 绑定不同，但公开名称相同。
    const moduleStart = immediate ? start.bind(this) : start
    const label = immediate ? 'bound #setImmediate' : 'bound #createTimer'
    Object.defineProperty(start, 'name', { value: label })
    if (immediate) Object.defineProperty(moduleStart, 'name', { value: label })
    Object.defineProperty(cancel, 'name', { value: 'bound #clearTimer' })
    this.#replace(globalThis, name, start)
    this.#replace(timers, name, moduleStart)
    this.#replace(globalThis, clear, cancel)
    this.#replace(timers, clear, cancel)
    // 原有异步迭代器按首次 next 时的全局 setInterval 排队，保留其取消与积压处理。
    const promised = repeat ? timerPromises.setInterval.bind(timerPromises)
      : immediate ? (value, options) => this.#wait(-1, value, options)
        : (delay, value, options) => this.#wait(delay, value, options)
    this.#replace(timerPromises, name, promised)
  }

  tick(time = 1) {
    this.#check()
    checkTime(time)
    this.#now += time
    for (;;) {
      const timer = this.#queue.heap[1]
      if (!timer || timer.runAt > this.#now) break
      Reflect.apply(timer.callback, undefined, timer.args)
      if (this.#queue.remove(timer) && timer.interval !== undefined) {
        timer.runAt += timer.interval
        this.#queue.add(timer)
      }
    }
  }

  enable(options = {}) {
    if (this.#enabled) invalidState('MockTimers is already enabled!')
    const apis = options?.apis || supported
    if (Number.isNaN(options?.now)) invalidValue("The argument 'now' epoch must be a positive integer received NaN. Received NaN")
    if (!Array.isArray(apis)) invalidArgumentType('options.apis', 'an instance of Array', apis)
    for (const [index, name] of apis.entries()) {
      if (typeof name !== 'string') invalidArgumentType('options.apis[' + index + ']', 'of type string', name)
      if (!supported.includes(name)) {
        invalidValue("The property 'options.apis' option " + name + ' is not supported. Received ' + inspect(name))
      }
    }
    const now = options?.now || 0
    if (now instanceof Date) this.#now = Date.prototype.getTime.call(now)
    else {
      if (typeof now !== 'number') invalidArgumentType('initialTime', 'of type number', now)
      checkTime(now)
      this.#now = now
    }
    this.#enabled = true
    try {
      for (const name of apis) this.#install(name)
    } catch (error) {
      this.reset()
      throw error
    }
  }

  setTime(time = 0) {
    if (typeof time !== 'number') invalidArgumentType('time', 'of type number', time)
    checkTime(time)
    this.#check()
    this.#now = time
  }

  [Symbol.dispose]() {
    this.reset()
  }

  reset() {
    if (!this.#enabled) return
    while (this.#restores.length) this.#restores.pop()()
    this.#queue = new TimerQueue()
    this.#now = 0
    this.#enabled = false
  }

  runAll() {
    this.#check()
    // Node 24 按调用时堆尾的触发时间前进一次，不会持续排空循环定时器。
    const last = this.#queue.heap.at(-1)
    if (last) this.tick(last.runAt - this.#now)
  }
}

constructorNames({ MockTimers, Timeout })
