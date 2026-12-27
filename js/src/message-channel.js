import { inspect } from 'node-inspect-extracted'
import {
  checkEventTarget, clearTargetListeners, CustomEvent, Event, EventTarget, nodeEventValues, nodeListener, nodeOnceListener,
  targetEventNames, targetListenerChanges, targetListeners,
} from './event-target'
import EventEmitter, { nodeTargetLimits } from './events'
import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'
import { ResourceReference } from './resources'
import { cloneMessage, portTransfers, structuredClone } from './transfer'

const permission = Symbol()
const peer = Symbol()
const receive = Symbol()
const dispatch = Symbol()
const collected = new FinalizationRegistry(resource => resource.stop())

export function receiveMessageOnPort(port) {
  if (!(port instanceof MessagePort || port instanceof BroadcastChannel)) {
    throw Object.assign(new TypeError('Expected a MessagePort'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return port[receive]()
}

class NodeEventTarget extends EventTarget {
  static defaultMaxListeners = EventEmitter.defaultMaxListeners

  constructor() {
    super()
    nodeTargetLimits.set(this, EventEmitter.defaultMaxListeners)
  }
  setMaxListeners(n) {
    EventEmitter.setMaxListeners(n, this)
  }
  getMaxListeners() {
    return this[EventEmitter.kMaxEventTargetListeners] ?? nodeTargetLimits.get(this)
  }
  eventNames() {
    return targetEventNames(this)
  }
  listenerCount(type) {
    return targetListeners(this, type).length
  }
  on(type, listener) {
    this.addEventListener(type, listener, nodeListener)
    return this
  }
  once(type, listener) {
    this.addEventListener(type, listener, nodeOnceListener)
    return this
  }
  addListener(type, listener) {
    return this.on(type, listener)
  }
  off(type, listener, options) {
    this.removeEventListener(type, listener, options)
    return this
  }
  removeListener(type, listener, options) {
    return this.off(type, listener, options)
  }
  removeAllListeners(type) {
    // Node 批量清除监听器不触发端口的逐项 unref，显式 off 和取消信号仍会更新引用。
    const notify = targetListenerChanges.get(this)
    targetListenerChanges.delete(this)
    try {
      for (const name of arguments.length ? [type] : this.eventNames()) clearTargetListeners(this, name)
    } finally {
      if (notify) targetListenerChanges.set(this, notify)
    }
    return this
  }
  emit(type, value) {
    if (typeof type !== 'string') invalidArgumentType('type', 'of type string', type)
    return this[dispatch](type, value)
  }
  [dispatch](type, value, ports) {
    if (!this.listenerCount(type)) return false
    const event = type === 'message' || type === 'messageerror'
      ? new MessageEvent(type, { data: value, ports })
      : new CustomEvent(type, { detail: value })
    nodeEventValues.set(event, value)
    try {
      this.dispatchEvent(event)
    } finally {
      nodeEventValues.delete(event)
    }
    return true
  }
}

// 属性监听器保留注册时的先后顺序，替换处理函数不会先移除再追加。
function messageAttributes(prototype) {
  for (const name of ['message', 'messageerror']) {
    const handlers = new WeakMap()
    Object.defineProperty(prototype, 'on' + name, {
      enumerable: true, configurable: true,
      get() {
        checkEventTarget(this)
        return handlers.get(this)?.handler ?? null
      },
      set(value) {
        checkEventTarget(this)
        let entry = handlers.get(this)
        if (!entry) {
          entry = function eventHandler(event) {
            if (typeof entry.handler === 'function') return entry.handler.call(this, event)
          }
          handlers.set(this, entry)
        }
        // 批量移除监听器不清空属性。重新赋值时补回缺失的注册，不重复添加仍在队列内的回调。
        entry.handler = value
        if (typeof value !== 'function') this.removeEventListener(name, entry)
        else if (!targetListeners(this, name).includes(entry)) this.addEventListener(name, entry)
      },
    })
  }
}

class MessagePortCloseEvent extends Event {}

// 消息队列属于当前 isolate，不与宿主命名端口共享数据或权限。
function illegalPort() {
  throw Object.assign(new TypeError('Constructor cannot be called'), { code: 'ERR_CONSTRUCT_CALL_INVALID' })
}

class MessagePort extends NodeEventTarget {
  static #check(value) {
    if (!(#closed in Object(value))) throw new TypeError('Illegal invocation')
  }
  #resource = new ResourceReference('MessagePort')
  #queue = []
  #started = false
  #scheduled = false
  #closing = false
  #closed = false
  #ref = false
  #activate = type => {
    if (type !== 'message') return
    this.start()
    this.ref()
  }
  #deactivate = type => {
    if (type !== 'message') return
    this.#started = false
    this.unref()
  }

  constructor(token = undefined) {
    super()
    if (token !== permission) illegalPort()
    collected.register(this, this.#resource, this)
    portTransfers.set(this, () => this.#prepareTransfer())
    super.addEventListener('newListener', this.#activate)
    super.addEventListener('removeListener', this.#deactivate)
    targetListenerChanges.set(this, (type, count, added) => {
      if (type !== 'message') return
      if (added && count === 1 && targetListeners(this, 'newListener').includes(this.#activate)) {
        this.#activate(type)
      } else if (!added && !count && targetListeners(this, 'removeListener').includes(this.#deactivate)) {
        this.#deactivate(type)
      }
    })
  }
  // 移动队列和对端关联，不复制原端口的监听器或引用状态。
  #prepareTransfer() {
    const target = new MessagePort(permission)
    const validate = () => {
      if (this.#closing || this.#closed) {
        throw new DOMException('MessagePort in transfer list is already detached', 'DataCloneError')
      }
    }
    return {
      target, validate,
      commit: () => {
        target.#queue = this.#queue
        this.#queue = []
        target[peer] = this[peer]
        if (target[peer]) target[peer][peer] = target
        this[peer] = undefined
        this.unref()
        this.close()
      },
    }
  }
  [inspect.custom]() {
    const result = Object.create(MessagePort.prototype)
    // 快照只保留公开状态，没有端口私有字段。禁止 inspect 再次进入同一个钩子。
    Object.defineProperty(result, inspect.custom, { value: undefined })
    result.active = !this.#closed
    if (!this.#closed) result.refed = this.#ref
    for (const key of Object.keys(this)) {
      Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(this, key))
    }
    return result
  }
  start() {
    MessagePort.#check(this)
    this.#started = true
    this.#drain()
  }
  ref() {
    MessagePort.#check(this)
    if (this.#closed) return
    this.#ref = true
    this.#resource.start()
  }
  unref() {
    MessagePort.#check(this)
    this.#ref = false
    this.#resource.stop()
  }
  hasRef() {
    MessagePort.#check(this)
    return this.#ref
  }
  postMessage(value = undefined, transfer = undefined) {
    MessagePort.#check(this)
    if (!arguments.length) {
      throw Object.assign(new TypeError('Not enough arguments to MessagePort.postMessage'), { code: 'ERR_MISSING_ARGS' })
    }
    const packet = cloneMessage(this, value, transfer)
    if (this.#closing || this.#closed) return
    const destination = this[peer]
    if (!destination || destination.#closed) return false
    if (packet.ports.includes(destination)) {
      process.emitWarning('The target port was posted to itself, and the communication channel was lost')
      this[peer] = undefined
      destination[peer] = undefined
      destination.close()
      setImmediate(() => this.#finish())
      return true
    }
    destination.#queue.push(packet)
    destination.#drain()
    return true
  }
  [receive]() {
    if (this.#queue.length) return { message: this.#queue.shift().message }
  }
  #deliver() {
    const { message, ports } = this.#queue.shift()
    this[dispatch]('message', message, ports)
  }
  #drain() {
    if (this.#closed || this.#closing || this.#scheduled || !this.#started || !this.#queue.length) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      if (this.#closed || this.#closing || !this.#started || !this.#queue.length) return
      this.#deliver()
      this.#drain()
    })
  }
  close(callback) {
    MessagePort.#check(this)
    if (this.#closed) return
    if (typeof callback === 'function') this.once('close', callback)
    if (this.#closing) return
    this.#closing = true
    portTransfers.set(this, null)
    setImmediate(() => {
      const other = this[peer]
      this[peer] = undefined
      this.#finish()
      if (!other || other.#closed) return
      other[peer] = undefined
      // 关闭发送端之前排队的消息先于对端 close 事件交付。
      while (other.#started && !other.#closing && other.#queue.length) {
        other.#deliver()
      }
      other.#finish()
    })
  }
  #finish() {
    if (this.#closed) return
    this.#closed = true
    portTransfers.set(this, null)
    this.unref()
    collected.unregister(this)
    this.#queue.length = 0
    this.dispatchEvent(new MessagePortCloseEvent('close'))
  }
}

export class MessageChannel {
  constructor() {
    const left = new MessagePort(permission)
    const right = new MessagePort(permission)
    left[peer] = right
    right[peer] = left
    this.port1 = left
    this.port2 = right
  }
}

// 注册表由当前会话独占。不同的 AndroidX isolate 没有共享的广播总线。
const groups = new Map()
function leave({ name, member }) {
  const group = groups.get(name)
  if (group?.delete(member) && !group.size) groups.delete(name)
}
const abandoned = new FinalizationRegistry(leave)

export class BroadcastChannel extends EventTarget {
  #name
  #member
  #channel

  constructor(name) {
    super()
    if (!arguments.length) {
      throw Object.assign(new TypeError('The "name" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
    }
    this.#name = '' + name
    this.#member = new WeakRef(this)
    let group = groups.get(this.#name)
    if (!group) groups.set(this.#name, group = new Set())
    group.add(this.#member)
    abandoned.register(this, { name: this.#name, member: this.#member }, this)
    this.#channel = new MessageChannel()
    this.#channel.port2.on('message', data => {
      if (this.#channel) this.dispatchEvent(new MessageEvent('message', { data }))
    })
  }
  get name() {
    return this.#name
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return 'BroadcastChannel'
    const nested = options.depth == null ? null : options.depth - 1
    return 'BroadcastChannel ' + inspect({ name: this.#name, active: !!this.#channel }, { ...options, depth: nested })
  }
  postMessage(message) {
    if (!arguments.length) {
      throw Object.assign(new TypeError('The "message" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
    }
    if (!this.#channel) throw new DOMException('BroadcastChannel is closed.', 'InvalidStateError')
    const copy = structuredClone(message)
    for (const member of groups.get(this.#name) ?? []) {
      if (member !== this.#member) member.deref()?.#channel?.port1.postMessage(copy)
    }
  }
  [receive]() {
    return receiveMessageOnPort(this.#channel?.port2)
  }
  ref() {
    this.#channel?.port2.ref()
    return this
  }
  unref() {
    this.#channel?.port2.unref()
    return this
  }
  close() {
    if (!this.#channel) return
    leave({ name: this.#name, member: this.#member })
    abandoned.unregister(this)
    this.#channel.port2.close()
    this.#channel = undefined
  }
}

constructorNames({ NodeEventTarget, MessagePort, MessagePortCloseEvent, MessageChannel, BroadcastChannel })
// 直接调用和 new 都由公开构造入口拒绝，只有 MessageChannel 或端口转移能创建有效实例。
const publicPort = new Proxy(MessagePort, { apply: illegalPort })
MessagePort.prototype.constructor = publicPort
export { publicPort as MessagePort }
Object.defineProperty(MessagePort.prototype, inspect.custom, { writable: false, configurable: false })
for (const Type of [MessagePort, BroadcastChannel]) messageAttributes(Type.prototype)
for (const [tag, Type] of Object.entries({ NodeEventTarget, MessagePort, MessageChannel, BroadcastChannel })) {
  const prototype = Type.prototype
  if (Type !== NodeEventTarget) {
    Object.defineProperty(prototype, Symbol.toStringTag, { value: tag, configurable: true })
  }
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (name === 'constructor' || (Type === BroadcastChannel && ['ref', 'unref'].includes(name))) continue
    Object.defineProperty(prototype, name, { enumerable: true })
  }
}
