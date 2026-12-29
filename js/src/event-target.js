import { Event as BaseEvent, EventTarget as Base, getEventAttributeValue, setEventAttributeValue, setWarningHandler } from 'event-target-shim'
import { invalidArgumentType } from './platform-operations'
import { inspect } from 'node-inspect-extracted'

function inspectFields(target, fields, options) {
  const depth = Number.isInteger(options.depth) ? options.depth - 1 : options.depth
  return target.constructor.name + ' ' + inspect(fields, { ...options, depth })
}

// Node 忽略不可取消事件及被动监听器的 preventDefault，不把浏览器实现的诊断栈写到标准错误。
setWarningHandler(({ code, message, args }) => {
  if (code !== 'W04' && code !== 'W05') console.warn(message, ...args)
})

const registrations = new WeakMap()
const eventReceivers = new WeakSet()
const abortedEvents = new WeakSet()
export const targetListenerChanges = new WeakMap()
export const workerMessageErrors = new WeakMap()
export const listenerLimit = Symbol('events.maxEventTargetListeners')
export const listenerWarned = Symbol('events.maxEventTargetListenersWarned')
let defaultLimit

// 仅由会话内的 node:events 安装，目标创建时保存默认值；不修改平台原有的 EventTarget。
export function installTargetLimits(readDefault) {
  defaultLimit = readDefault
}

function checkListenerCount(target, type, count) {
  const max = target[listenerLimit]
  // onabort 由底层事件属性维护，不在 addEventListener 的去重表中。
  if (type === 'abort' && states.has(target) && typeof getEventAttributeValue(target, type) === 'function') count++
  if (!(max > 0 && count > max) || target[listenerWarned]) return
  target[listenerWarned] = true
  const message = 'Possible EventTarget memory leak detected. ' + count + ' ' + type +
    ' listeners added to ' + inspect(target, { depth: -1 }) + '. MaxListeners is ' + max +
    '. Use events.setMaxListeners() to increase limit'
  const warning = Object.assign(new Error(message), {
    name: 'MaxListenersExceededWarning', target, type, count,
  })
  globalThis.process?.emitWarning(warning)
}

const hybridDispatch = Symbol.for('nodejs.internal.kHybridDispatch')
const routes = new WeakMap()
const dispatched = new WeakSet()
const stopped = new WeakSet()
// NodeEventTarget 的 on 与 addEventListener 共用同一份注册表。混合派发时仅 on 接收原始参数。
export const nodeListener = Object.freeze({})
export const nodeOnceListener = Object.freeze({ once: true })
export const nodeEventValues = new WeakMap()

export function targetEventNames(target) {
  return [...(registrations.get(target)?.keys() ?? [])]
}

export function clearTargetListeners(target, name) {
  const entries = registrations.get(target)?.get(name)
  for (const { listener, capture } of entries?.slice() ?? []) {
    EventTarget.prototype.removeEventListener.call(target, name, listener, { capture })
  }
}
const targets = new WeakMap()
const protectedAbort = Symbol('protectedAbort')
const createSignal = Symbol('createSignal')
const states = new WeakMap()
const collected = new FinalizationRegistry(({ source, child }) => source.deref()?.dependents.delete(child))

// 组合信号可能只剩监听器，没有脚本变量持有。由仍能触发取消的源保留它，最后一个监听移除时解除。
function retain(signal) {
  const state = states.get(signal)
  if (!state?.sources?.length || state.aborted) return
  const listening = registrations.get(signal)?.has('abort') || getEventAttributeValue(signal, 'abort') != null
  for (const { source } of state.sources) {
    const owner = source.deref()
    if (listening) owner?.observed.add(signal)
    else owner?.observed.delete(signal)
  }
}

function invalid(name) {
  throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
}

// 按输入顺序完成 Web IDL 序列校验。重复信号只注册一次，但仍占据原始索引。
function signalSources(signals) {
  const object = value => value !== null && (typeof value === 'object' || typeof value === 'function')
  function reject(message = 'signals cannot be converted to sequence.') {
    throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (!object(signals)) reject()
  const iterator = signals[Symbol.iterator]
  if (typeof iterator !== 'function') reject()
  const cursor = Reflect.apply(iterator, signals, [])
  if (!object(cursor)) reject()
  const next = cursor.next
  if (typeof next !== 'function') reject()
  const sources = new Set()
  for (let index = 0; ; index++) {
    const step = Reflect.apply(next, cursor, [])
    if (!object(step)) reject()
    if (step.done) return sources
    const signal = step.value
    if (!states.has(signal)) reject('signals[' + index + '] is not of type AbortSignal.')
    sources.add(signal)
  }
}

function missing(argument) {
  const label = argument === 'listener' ? '"type" and "listener" arguments' : '"' + argument + '" argument'
  throw Object.assign(new TypeError('The ' + label + ' must be specified'), { code: 'ERR_MISSING_ARGS' })
}

function eventName(type) {
  if (typeof type === 'symbol') {
    throw Object.assign(new TypeError('Value is a Symbol and cannot be converted to a string.'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return String(type)
}

function validateListener(listener) {
  if (typeof listener !== 'function' && typeof listener !== 'object') {
    invalidArgumentType('listener', 'an instance of EventListener', listener)
  }
}

export class Event extends BaseEvent {
  #timeStamp = globalThis.performance?.now() ?? super.timeStamp
  #cancelBubble = false
  #prevented = false

  constructor(type, options = undefined) {
    if (!arguments.length) missing('type')
    if (options != null && (typeof options !== 'object' || Array.isArray(options))) {
      invalidArgumentType('options', 'of type object', options)
    }
    const init = { bubbles: options?.bubbles, cancelable: options?.cancelable, composed: options?.composed }
    super('' + type, init)
  }
  initEvent(type, bubbles = false, cancelable = false) {
    if (!arguments.length) missing('type')
    if (this.currentTarget) return
    // Node 切换 cancelable 时只是暂时隐藏已取消状态，再次允许取消时仍可观察。
    this.#prevented ||= super.defaultPrevented
    super.initEvent('' + type, bubbles, cancelable)
    if (this.#prevented && super.cancelable) super.preventDefault()
  }
  get isTrusted() {
    return abortedEvents.has(this)
  }
  get timeStamp() {
    return this.#timeStamp
  }
  get returnValue() {
    return !super.defaultPrevented
  }
  set returnValue(value) {
    if (!value) super.preventDefault()
  }
  get type() {
    // 分发键和显式事件的 type 可以不同。底层派发器首先按 type 查找监听器，回调仍读取事件自己的类型。
    if (!routes.has(this)) return super.type
    const name = routes.get(this)
    routes.delete(this)
    return name
  }
  get currentTarget() {
    return dispatched.has(this) ? null : super.currentTarget
  }
  get eventPhase() {
    return dispatched.has(this) ? 0 : super.eventPhase
  }
  composedPath() {
    return dispatched.has(this) ? [] : super.composedPath()
  }
  get cancelBubble() {
    return this.#cancelBubble
  }
  set cancelBubble(value) {
    if (value) this.#cancelBubble = true
  }
  stopPropagation() {
    this.#cancelBubble = true
  }
  stopImmediatePropagation() {
    this.#cancelBubble = true
    stopped.add(this)
    super.stopImmediatePropagation()
  }
  get target() {
    return super.target ?? targets.get(this) ?? null
  }
  get srcElement() {
    return this.target
  }
  // 所有事件子类只显示事件状态，不读取消息内容或派发目标的自定义属性。
  [inspect.custom](depth, options) {
    if (!this || typeof this !== 'object' || !(#timeStamp in this)) {
      throw Object.assign(new TypeError('Value of "this" must be of type Event'), { code: 'ERR_INVALID_THIS' })
    }
    if (depth < 0) return this.constructor.name
    return inspectFields(this, {
      type: super.type,
      defaultPrevented: super.defaultPrevented,
      cancelable: super.cancelable,
      timeStamp: this.#timeStamp,
    }, options)
  }
}

export class CustomEvent extends Event {
  #detail

  constructor(type, options = undefined) {
    if (!arguments.length) missing('type')
    super(type, options)
    this.#detail = options?.detail ?? null
  }
  get detail() {
    if (!(#detail in this)) {
      throw Object.assign(new TypeError('Value of "this" must be of type CustomEvent'), { code: 'ERR_INVALID_THIS' })
    }
    return this.#detail
  }
}
Object.defineProperty(CustomEvent.prototype, 'detail', { enumerable: true })

export function targetListeners(target, type) {
  if (!(target instanceof EventTarget)) invalid('event target')
  return registrations.get(target)?.get(String(type))?.map(item => item.listener) ?? []
}

function invalidReceiver(name) {
  throw Object.assign(new TypeError('Value of "this" must be of type ' + name), { code: 'ERR_INVALID_THIS' })
}

export function checkEventTarget(target) {
  if (!eventReceivers.has(target)) invalidReceiver('EventTarget')
}

export class EventTarget extends Base {
  constructor(...args) {
    super(...args)
    eventReceivers.add(this)
    if (defaultLimit) {
      this[listenerLimit] = defaultLimit()
      this[listenerWarned] = false
    }
  }
  [inspect.custom](depth, options) {
    return depth < 0 ? this.constructor.name : inspectFields(this, {}, options)
  }

  addEventListener(type, listener, options = undefined) {
    if (arguments.length < 2) missing('listener')
    if (options != null && !['object', 'function', 'boolean'].includes(typeof options)) {
      invalidArgumentType('options', 'of type object', options)
    }
    // 注册选项的 getter 可观察，即使监听器为空或重复，也要按原生顺序只取一次。
    const once = !!options?.once
    const useCapture = typeof options === 'boolean' ? options : !!options?.capture
    const passive = !!options?.passive
    const signal = options?.signal
    if (signal !== undefined && typeof signal?.aborted !== 'boolean') {
      invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
    }
    if (signal?.aborted) return
    if (listener == null) {
      const warning = Object.assign(new Error('addEventListener called with ' + listener + ' which has no effect.'), {
        name: 'AddEventListenerArgumentTypeWarning', target: this, type,
      })
      globalThis.process?.emitWarning(warning)
      return
    }
    validateListener(listener)
    const name = eventName(type)
    let events = registrations.get(this)
    if (!events) registrations.set(this, events = new Map())
    let list = events.get(name)
    if (!list) events.set(name, list = [])
    const remove = () => this.removeEventListener(name, listener, { capture: useCapture })
    const existing = list.find(item => item.listener === listener && item.capture === useCapture)
    if (existing) {
      // 同一个监听器只派发一次。重复注册时附加的取消信号仍然可以撤销它。
      if (signal) (existing.aborts ??= []).push(addAbortListener(signal, remove))
      return
    }
    const raw = options === nodeListener || options === nodeOnceListener
    // 只接管 Worker 父端口的消息监听异常，普通事件不读取回调返回值的 then。
    const report = name === 'message' && workerMessageErrors.get(this)
    const deliver = event => {
      if (once) remove()
      let result
      if (raw && typeof listener === 'function' && nodeEventValues.has(event)) {
        result = listener.call(this, nodeEventValues.get(event))
      } else {
        result = typeof listener === 'function' ? listener.call(this, event) : listener.handleEvent?.(event)
        // Node 在第一个 Web 回调返回时结束当前事件阶段，后续回调仍共享同一事件。
        dispatched.add(event)
      }
      if (report && result != null) {
        const then = result.then
        if (typeof then === 'function') Reflect.apply(then, result, [undefined, report])
      }
    }
    const invoke = report ? event => {
      try {
        deliver(event)
      } catch (error) {
        report(error)
      }
    } : deliver
    const item = { listener, invoke, capture: useCapture, protected: !!options?.[protectedAbort] }
    if (signal) item.aborts = [addAbortListener(signal, remove)]
    list.push(item)
    super.addEventListener(name, invoke, { capture: useCapture, passive })
    checkListenerCount(this, name, list.length)
    targetListenerChanges.get(this)?.(name, list.length, true)
    if (name === 'abort') retain(this)
  }

  removeEventListener(type, listener, options = undefined) {
    if (arguments.length < 2) missing('listener')
    if (listener == null) return
    validateListener(listener)
    const name = eventName(type)
    const useCapture = options?.capture === true
    const list = registrations.get(this)?.get(name)
    if (!list) return
    const index = list.findIndex(item => item.listener === listener && item.capture === useCapture)
    if (index < 0) return
    const [item] = list.splice(index, 1)
    super.removeEventListener(name, item.invoke, useCapture)
    for (const subscription of item.aborts ?? []) subscription[Symbol.dispose]()
    if (!list.length) registrations.get(this).delete(name)
    targetListenerChanges.get(this)?.(name, list.length, false)
    if (name === 'abort') retain(this)
  }

  dispatchEvent(event) {
    if (!arguments.length) missing('event')
    if (!(event instanceof Event)) invalidArgumentType('event', 'an instance of Event', event)
    if (event.currentTarget) {
      throw Object.assign(new Error('The event "' + event.type + '" is already being dispatched'), { code: 'ERR_EVENT_RECURSION' })
    }
    const value = nodeEventValues.has(event) ? nodeEventValues.get(event) : event
    this[hybridDispatch](value, event.type, event)
    return !event.defaultPrevented
  }

  [hybridDispatch](value, type, event) {
    if (event !== undefined) targets.set(event, this)
    const list = registrations.get(this)?.get(type)
    if (!list?.length && (typeof type !== 'string' || !getEventAttributeValue(this, type))) return true
    if (event === undefined) {
      const message = (type === 'message' || type === 'messageerror') &&
        typeof MessagePort === 'function' && this instanceof MessagePort
      event = message ? new MessageEvent(type, { data: value }) : new CustomEvent(type, { detail: value })
      targets.set(event, this)
    }
    const pending = type === 'abort' && list?.filter(item => item.protected)
    const prior = nodeEventValues.has(event)
    const previous = nodeEventValues.get(event)
    nodeEventValues.set(event, value)
    try {
      // Node 对同一事件再次派发时仍保留停止标志，受保护的取消监听器继续独立处理。
      if (!stopped.has(event)) {
        if (event.type !== type) routes.set(event, type)
        super.dispatchEvent(event)
      }
    } finally {
      routes.delete(event)
      dispatched.delete(event)
      if (prior) nodeEventValues.set(event, previous)
      else nodeEventValues.delete(event)
    }
    // addAbortListener 的一次性监听不受其他监听器 stopImmediatePropagation 的影响。
    if (pending) {
      for (const item of pending) {
        if (!list.includes(item)) continue
        try {
          item.invoke(event)
        } catch (failure) {
          queueMicrotask(() => { throw failure })
        }
      }
    }
  }
}

// Node 的阶段常量只在构造器上继承。仅调整独立沙箱中的 shim，不修改页面自带的 Event。
for (const name of ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE']) {
  Object.defineProperty(Event, name, { enumerable: true, value: BaseEvent[name] })
  if (globalThis.Event === undefined) delete BaseEvent.prototype[name]
}

// 暴露事件自身的标准成员，同时复用底层派发器对被动监听器和可取消状态的处理。
for (const key of ['preventDefault', 'cancelable', 'defaultPrevented', 'bubbles', 'composed']) {
  const descriptor = Object.getOwnPropertyDescriptor(BaseEvent.prototype, key)
  Object.defineProperty(Event.prototype, key, { ...descriptor, enumerable: true })
}
Object.defineProperty(Event.prototype, 'isTrusted', { enumerable: true, configurable: false })
for (const Type of [Event, EventTarget]) {
  for (const name of Object.getOwnPropertyNames(Type.prototype)) {
    if (name !== 'constructor') Object.defineProperty(Type.prototype, name, { enumerable: true })
  }
}
EventTarget[Symbol.for('nodejs.event_target')] = true

export function addAbortListener(signal, listener) {
  if (typeof signal?.aborted !== 'boolean' || typeof signal.addEventListener !== 'function') invalid('signal')
  if (typeof listener !== 'function') invalid('listener')
  if (signal.aborted) queueMicrotask(listener)
  else signal.addEventListener('abort', listener, { once: true, [protectedAbort]: true })
  return { [Symbol.dispose]() { signal.removeEventListener('abort', listener) } }
}

function failure(message, name, code) {
  return typeof DOMException === 'function' ? new DOMException(message, name) : Object.assign(new Error(message), { name, code })
}

function abort(signal, reason = failure('This operation was aborted', 'AbortError', 20)) {
  const pending = [signal]
  const changed = []
  // 先更新整条依赖链的状态，再依次派发事件，监听器可以直接读取组合信号的原因。
  for (const target of pending) {
    const state = states.get(target)
    if (state.aborted) continue
    state.aborted = true
    state.reason = reason
    changed.push(target)
    for (const ref of state.dependents) {
      const next = ref.deref()
      if (next) pending.push(next)
    }
    for (const { source, child } of state.sources ?? []) {
      const owner = source.deref()
      owner?.dependents.delete(child)
      owner?.observed.delete(target)
      collected.unregister(child)
    }
    state.sources = undefined
    state.dependents.clear()
    state.observed.clear()
  }
  for (const target of changed) {
    const event = new Event('abort')
    abortedEvents.add(event)
    target.dispatchEvent(event)
  }
}

function signalState(signal) {
  const state = states.get(signal)
  if (!state) invalidReceiver('AbortSignal')
  return state
}

export class AbortSignal extends EventTarget {
  constructor(token = undefined) {
    super()
    if (token !== createSignal) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
    if (defaultLimit) this[listenerLimit] = 0
    states.set(this, { aborted: false, dependents: new Set(), observed: new Set() })
  }
  get aborted() {
    return signalState(this).aborted
  }
  get reason() {
    return signalState(this).reason
  }
  [inspect.custom](depth, options) {
    return depth < 0 ? this : inspectFields(this, { aborted: this.aborted }, options)
  }
  throwIfAborted() {
    const state = signalState(this)
    if (state.aborted) throw state.reason
  }
  static abort(reason = undefined) {
    const signal = new AbortSignal(createSignal)
    abort(signal, reason)
    return signal
  }
  static timeout(delay) {
    if (typeof delay !== 'number') invalid('delay')
    if (!Number.isInteger(delay) || delay < 0 || delay > 0xffffffff) {
      throw Object.assign(new RangeError('Invalid timeout'), { code: 'ERR_OUT_OF_RANGE' })
    }
    const signal = new AbortSignal(createSignal)
    setTimeout(() => abort(signal, failure('The operation was aborted due to timeout', 'TimeoutError', 23)), delay).unref?.()
    return signal
  }
  static any(signals) {
    const sources = signalSources(signals)
    const result = new AbortSignal(createSignal)
    const roots = new Set()
    for (const source of sources) {
      if (source.aborted) {
        abort(result, source.reason)
        return result
      }
      // 直接订阅原始源。中间组合信号即使已被回收，也不会截断后续取消传播。
      const parent = states.get(source)
      if (!parent.sources) roots.add(parent)
      else for (const link of parent.sources) {
        const root = link.source.deref()
        if (root) roots.add(root)
      }
    }
    const links = states.get(result).sources = []
    for (const root of roots) {
      const child = new WeakRef(result)
      const link = { source: new WeakRef(root), child }
      links.push(link)
      root.dependents.add(child)
      collected.register(result, link, child)
    }
    return result
  }
}

Object.defineProperty(AbortSignal.prototype, 'aborted', { enumerable: true })
Object.defineProperty(AbortSignal.prototype, 'onabort', {
  configurable: true,
  enumerable: true,
  get() {
    checkEventTarget(this)
    return getEventAttributeValue(this, 'abort')
  },
  set(value) {
    checkEventTarget(this)
    setEventAttributeValue(this, 'abort', value)
    if (typeof value === 'function') checkListenerCount(this, 'abort', registrations.get(this)?.get('abort')?.length ?? 0)
    retain(this)
  },
})

export class AbortController {
  #signal = new AbortSignal(createSignal)
  get signal() {
    return this.#signal
  }
  [inspect.custom](depth, options) {
    return depth < 0 ? this : inspectFields(this, { signal: this.signal }, options)
  }
  abort(reason = undefined) {
    abort(this.#signal, reason)
  }
}
Object.defineProperties(AbortController.prototype, {
  signal: { enumerable: true },
  abort: { enumerable: true },
})
