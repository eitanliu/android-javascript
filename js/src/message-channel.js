import { defineEventAttribute, getEventAttributeValue, setEventAttributeValue } from 'event-target-shim'
import { Event, EventTarget } from './event-target'
import EventEmitter from './events'
import { ResourceReference } from './resources'
import { structuredClone } from './transfer'

const permission = Symbol()
const peer = Symbol()
const receive = Symbol()

export function receiveMessageOnPort(port) {
  if (!(port instanceof MessagePort)) {
    throw Object.assign(new TypeError('Expected a MessagePort'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return port[receive]()
}

// 消息队列属于当前 isolate，不与宿主命名端口共享数据或权限。
export class MessagePort extends EventTarget {
  #events = new EventEmitter()
  #resource = new ResourceReference('MessagePort')
  #queue = []
  #started = false
  #scheduled = false
  #closed = false
  #ref = false

  constructor(token) {
    super()
    if (token !== permission) throw Object.assign(new TypeError('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
  }
  start() {
    this.#started = true
    this.#drain()
  }
  ref() {
    if (this.#closed) return
    this.#ref = true
    this.#resource.start()
  }
  unref() {
    this.#ref = false
    this.#resource.stop()
  }
  hasRef() {
    return this.#ref
  }
  get onmessage() {
    return getEventAttributeValue(this, 'message')
  }
  set onmessage(handler) {
    setEventAttributeValue(this, 'message', handler)
    if (this.onmessage) {
      this.start()
      this.ref()
    } else if (!this.#events.listenerCount('message')) this.unref()
  }
  on(name, fn) {
    this.#events.on(name, fn)
    if (name === 'message') {
      this.start()
      this.ref()
    }
    return this
  }
  once(name, fn) {
    const wrapped = (...args) => {
      this.off(name, wrapped)
      fn.apply(this, args)
    }
    wrapped.listener = fn
    return this.on(name, wrapped)
  }
  off(name, fn) {
    this.#events.off(name, fn)
    if (name === 'message' && !this.#events.listenerCount(name) && !this.onmessage) this.unref()
    return this
  }
  addListener(name, fn) {
    return this.on(name, fn)
  }
  removeListener(name, fn) {
    return this.off(name, fn)
  }
  addEventListener(type, listener, options) {
    super.addEventListener(type, listener, options)
    if (type === 'message' && listener) {
      this.start()
      this.ref()
    }
  }
  postMessage(value, transfer) {
    if (this.#closed) return
    const destination = this[peer]
    if (!destination || destination.#closed) return false
    const copy = structuredClone(value, Array.isArray(transfer) ? { transfer } : transfer)
    destination.#queue.push(copy)
    destination.#drain()
    return true
  }
  [receive]() {
    if (this.#queue.length) return { message: this.#queue.shift() }
  }
  #drain() {
    if (this.#closed || this.#scheduled || !this.#started || !this.#queue.length) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      if (this.#closed || !this.#queue.length) return
      const data = this.#queue.shift()
      this.#drain()
      this.dispatchEvent(new MessageEvent('message', { data }))
      this.#events.emit('message', data)
    })
  }
  close(callback) {
    if (this.#closed) return
    if (callback) this.once('close', callback)
    const other = this[peer]
    this[peer] = undefined
    if (other) other[peer] = undefined
    this.#finish()
    other?.#finish()
  }
  #finish() {
    if (this.#closed) return
    this.#closed = true
    this.unref()
    this.#queue.length = 0
    setImmediate(() => {
      this.dispatchEvent(new Event('close'))
      this.#events.emit('close')
      this.#events.removeAllListeners()
    })
  }
}

defineEventAttribute(MessagePort.prototype, 'messageerror')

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
