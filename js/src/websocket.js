import { getEventAttributeValue, setEventAttributeValue } from 'event-target-shim'
import { Event, EventTarget } from './event-target'
import { constructorNames } from './properties'

function eventString(value, prefix, field) {
  if (typeof value === 'symbol') {
    throw new TypeError(prefix + ': ' + field + ' is a symbol, which cannot be converted to a DOMString.')
  }
  return String(value)
}

function eventOptions(value, prefix) {
  if (value == null) return {}
  if (typeof value !== 'object' && typeof value !== 'function') {
    throw new TypeError(prefix + ': Expected ' + value + ' to be one of: Null, Undefined, Object.')
  }
  return value
}

class CloseEvent extends Event {
  #code
  #reason
  #clean
  constructor(type, options = {}) {
    if (!arguments.length) throw new TypeError('CloseEvent constructor: 1 argument required, but 0 found.')
    // Web IDL 字典按名称顺序逐项读取和转换，避免父类再次访问调用方的 getter。
    const name = eventString(type, 'CloseEvent constructor', 'type')
    options = eventOptions(options, 'undefined')
    const { bubbles, cancelable, code = 0 } = options
    const number = Number(code)
    const { composed, reason = '' } = options
    const message = text(reason)
    const clean = !!options.wasClean
    super(name, { bubbles, cancelable, composed })
    this.#code = Number.isFinite(number) && number !== 0 ? Math.trunc(number) % 65536 : 0
    this.#reason = message
    this.#clean = clean
  }
  get code() {
    return this.#code
  }
  get reason() {
    return this.#reason
  }
  get wasClean() {
    return this.#clean
  }
}

class MessageEvent extends Event {
  #options
  constructor(type, options = {}) {
    if (!arguments.length) throw new TypeError('MessageEvent constructor: 1 argument required, but 0 found.')
    const prefix = 'MessageEvent constructor'
    const name = eventString(type, prefix, 'type')
    options = eventOptions(options, prefix)
    const { bubbles, cancelable, composed, data = null, lastEventId = '' } = options
    const id = eventString(lastEventId, prefix, 'eventInitDict.lastEventId')
    const { origin = '' } = options
    const address = text(origin)
    const { ports = [] } = options
    if (!iterable(ports)) throw new TypeError('Expected iterable ports')
    const list = []
    for (const port of ports) {
      if (!(port instanceof MessagePort)) throw new TypeError('Expected a MessagePort')
      list.push(port)
    }
    const { source = null } = options
    if (source !== null && !(source instanceof MessagePort)) throw new TypeError('Expected a MessagePort source')
    super(name, { bubbles, cancelable, composed })
    // 构造时复制并冻结端口列表。消息内容本身保留原始引用。
    this.#options = { data, origin: address, lastEventId: id, source, ports: Object.freeze(list) }
  }
  get data() {
    return this.#options.data
  }
  get origin() {
    return this.#options.origin
  }
  get lastEventId() {
    return this.#options.lastEventId
  }
  get source() {
    return this.#options.source
  }
  get ports() {
    return this.#options.ports
  }
  initMessageEvent(type, bubbles = false, cancelable = false, data = null, origin = '', lastEventId = '', source = null, ports = []) {
    if (!arguments.length) throw new TypeError('MessageEvent.initMessageEvent: 1 argument required, but 0 found.')
    return new MessageEvent(type, { bubbles, cancelable, data, origin, lastEventId, source, ports })
  }
}

function text(value) {
  const string = ''.concat(value)
  return string.toWellFormed?.() ?? new TextDecoder('utf8', { ignoreBOM: true }).decode(new TextEncoder().encode(string))
}

function iterable(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && Symbol.iterator in value
}

function protocol(value, path) {
  // Node 24 在这条联合类型转换路径上未传前缀和选项名，原生错误会显示 undefined。
  if (typeof value === 'symbol') throw new TypeError('undefined: ' + path + ' is a symbol, which cannot be converted to a DOMString.')
  return String(value)
}

function socketOptions(value) {
  let dispatcher
  let headers
  let path = 'undefined'
  if (value !== null && (typeof value === 'object' || typeof value === 'function') && !iterable(value)) {
    // 字典字段按 Web IDL 顺序读取一次。协议转换必须先于地址转换。
    dispatcher = value.dispatcher
    const init = value.headers
    if (init != null) headers = new Headers(init)
    value = value.protocols
    if (value === undefined) value = []
    path += '.protocols'
  }
  const protocols = []
  if (iterable(value)) {
    const iterator = value[Symbol.iterator]?.()
    if (typeof iterator?.next !== 'function') throw new TypeError('undefined: ' + path + ' is not iterable.')
    for (;;) {
      const entry = iterator.next()
      if (entry.done) break
      protocols.push(protocol(entry.value, path + '[' + protocols.length + ']'))
    }
  } else protocols.push(protocol(value, path))
  return { protocols, headers, dispatcher }
}

// Node 24 的 unsigned short 使用 Clamp，先限制范围，再按整数部分的奇偶选择取整方向。
function closeCode(value) {
  const number = Math.min(65535, Math.max(0, Number(value)))
  if (Number.isNaN(number)) return 0
  return Math.floor(number) % 2 === 0 ? Math.floor(number) : Math.ceil(number)
}

export function webSockets(request) {
  const call = (...args) => request('websocket', args).promise
  function receiver(value) {
    if (!Function.prototype[Symbol.hasInstance].call(WebSocket, value)) {
      throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' })
    }
  }
  class WebSocket extends EventTarget {
    #url
    #id
    #protocol = ''
    #extensions = ''
    #state = 0
    #buffered = 0
    #binary = 'blob'
    #writes = Promise.resolve()

    constructor(value, options = []) {
      super()
      if (!arguments.length) throw new TypeError('WebSocket constructor: 1 argument required, but 0 found.')
      const { protocols, headers, dispatcher } = socketOptions(options)
      const url = text(value)
      try {
        this.#url = new URL(url)
      } catch (error) {
        throw new DOMException(error, 'SyntaxError')
      }
      if (this.#url.protocol === 'http:') this.#url.protocol = 'ws:'
      if (this.#url.protocol === 'https:') this.#url.protocol = 'wss:'
      if (!['ws:', 'wss:'].includes(this.#url.protocol)) {
        throw new DOMException('expected a ws: or wss: url', 'SyntaxError')
      }
      if (this.#url.href.includes('#')) throw new DOMException('hash', 'SyntaxError')
      if (protocols.some(name => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) ||
          new Set(protocols.map(name => name.toLowerCase())).size !== protocols.length) {
        throw new DOMException('Invalid Sec-WebSocket-Protocol value', 'SyntaxError')
      }
      // 仍由宿主逐个授权来源。不能静默忽略脚本要求的自定义调度器或请求头。
      if (this.#url.username || this.#url.password) throw new DOMException('Invalid WebSocket URL', 'SyntaxError')
      if (dispatcher !== undefined || headers != null) {
        throw new DOMException('Custom WebSocket dispatchers and headers are unavailable', 'NotSupportedError')
      }
      this.#listen(protocols)
    }

    async #listen(protocols) {
      try {
        this.#id = await call('open', this.url, protocols)
        if (this.#state === WebSocket.CLOSING) await call('close', this.#id, 1000, '')
        while (this.#state !== WebSocket.CLOSED) {
          const value = await call('next', this.#id)
          if (value.type === 'open' && this.#state === WebSocket.CONNECTING) {
            this.#state = WebSocket.OPEN
            this.#protocol = value.protocol
            this.#extensions = value.extensions
            this.dispatchEvent(new Event('open'))
          } else if (value.type === 'message' && this.#state === WebSocket.OPEN) {
            let data = value.text
            if (value.bytes !== undefined) {
              const raw = Uint8Array.from(Buffer.from(value.bytes, 'base64'))
              data = this.#binary === 'blob' ? new Blob([raw]) : raw.buffer
            }
            this.dispatchEvent(new MessageEvent('message', { data, origin: this.#url.origin }))
          } else if (value.type === 'close') {
            this.#state = WebSocket.CLOSED
            this.dispatchEvent(new CloseEvent('close', { ...value, wasClean: true }))
          }
        }
      } catch {
        this.#fail()
      }
    }

    #fail() {
      if (this.#state === WebSocket.CLOSED) return
      this.#state = WebSocket.CLOSED
      if (this.#id) call('discard', this.#id).catch(() => {})
      this.dispatchEvent(new Event('error'))
      this.dispatchEvent(new CloseEvent('close', { code: 1006 }))
    }

    send(value) {
      receiver(this)
      if (!arguments.length) throw new TypeError('WebSocket.send: 1 argument required, but 0 found.')
      const blob = value instanceof Blob
      const binary = blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)
      let content = binary ? value : text(value)
      if (this.#state === WebSocket.CONNECTING) throw new DOMException('Sent before connected.', 'InvalidStateError')
      if (this.#state !== WebSocket.OPEN) return
      if (binary && !blob) {
        const view = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value)
        content = Buffer.from(view)
      }
      const length = blob ? value.size : Buffer.byteLength(content)
      this.#buffered += length
      this.#writes = this.#writes.then(async () => {
        if (blob) content = Buffer.from(await value.arrayBuffer())
        await call(binary ? 'bytes' : 'text', this.#id, binary ? content.toString('base64') : content)
      }).catch(() => this.#fail()).finally(() => { this.#buffered -= length })
    }

    close(code = 1000, reason = '') {
      receiver(this)
      code = closeCode(code)
      reason = text(reason)
      const state = this.#state
      if (code !== 1000 && (code < 3000 || code > 4999)) {
        throw new DOMException('invalid code', 'InvalidAccessError')
      }
      const size = Buffer.byteLength(reason)
      if (size > 123) {
        throw new DOMException('Reason must be less than 123 bytes; received ' + size, 'SyntaxError')
      }
      if (state >= WebSocket.CLOSING) return
      this.#state = WebSocket.CLOSING
      if (this.#id) this.#writes.then(() => call('close', this.#id, code, reason)).catch(() => this.#fail())
    }

    get readyState() {
      receiver(this)
      return this.#state
    }
    get bufferedAmount() {
      receiver(this)
      return this.#buffered
    }
    get url() {
      receiver(this)
      return this.#url.href
    }
    get protocol() {
      receiver(this)
      return this.#protocol
    }
    get extensions() {
      receiver(this)
      return this.#extensions
    }
    get binaryType() {
      receiver(this)
      return this.#binary
    }
    set binaryType(value) {
      receiver(this)
      this.#binary = value === 'arraybuffer' ? value : 'blob'
    }

    static {
      function target(value) {
        receiver(value)
        if (!(#state in value)) throw new TypeError('WebSocket is not initialized')
        return value
      }
      for (const type of ['open', 'message', 'error', 'close']) {
        const key = 'on' + type
        const attribute = {
          get [key]() { return getEventAttributeValue(target(this), type) },
          set [key](value) { setEventAttributeValue(target(this), type, value) },
        }
        Object.defineProperty(this.prototype, key, Object.getOwnPropertyDescriptor(attribute, key))
      }
    }
  }

  constructorNames({ WebSocket, MessageEvent, CloseEvent }, true)
  for (const Type of [WebSocket, MessageEvent, CloseEvent]) {
    for (const name of Object.getOwnPropertyNames(Type.prototype)) {
      if (name !== 'constructor') Object.defineProperty(Type.prototype, name, { enumerable: true })
    }
  }
  for (const [key, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
    Object.defineProperty(WebSocket, key, { value, enumerable: true })
    Object.defineProperty(WebSocket.prototype, key, { value, enumerable: true })
  }
  return { WebSocket, MessageEvent, CloseEvent }
}
