import { defineEventAttribute } from 'event-target-shim'
import { Event, EventTarget } from './event-target'
import { constructorNames } from './properties'

for (const name of ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE']) {
  Object.defineProperty(Event, name, { enumerable: true, value: Event[name], configurable: false, writable: false })
}

class CloseEvent extends Event {
  #code
  #reason
  #clean
  constructor(type, options = {}) {
    if (!arguments.length) throw new TypeError('CloseEvent constructor: 1 argument required, but 0 found.')
    options ??= {}
    super(type, options)
    const { code = 0, reason = '' } = options
    const number = +code
    this.#code = Number.isFinite(number) ? Math.trunc(number) % 65536 : 0
    this.#reason = '' + reason
    this.#clean = !!options.wasClean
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
    options ??= {}
    super(type, options)
    const { data = null, origin = '', lastEventId = '', source = null, ports = [] } = options
    if (source !== null && !(source instanceof MessagePort)) throw new TypeError('Expected a MessagePort source')
    if (typeof ports?.[Symbol.iterator] !== 'function') throw new TypeError('Expected iterable ports')
    const list = []
    for (const port of ports) {
      if (!(port instanceof MessagePort)) throw new TypeError('Expected a MessagePort')
      list.push(port)
    }
    // 构造时复制并冻结端口列表。消息内容本身保留原始引用。
    this.#options = { data, origin: '' + origin, lastEventId: '' + lastEventId, source, ports: Object.freeze(list) }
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
    if (!arguments.length) throw new TypeError('Expected an event type')
    return new MessageEvent(type, { bubbles, cancelable, data, origin, lastEventId, source, ports })
  }
}

function invalid(name, code, message) {
  return Object.assign(new Error(message), { name, code })
}

export function webSockets(request) {
  const call = (...args) => request('websocket', args).promise
  class WebSocket extends EventTarget {
    #url
    #id
    #protocol = ''
    #extensions = ''
    #state = 0
    #buffered = 0
    #binary = 'blob'
    #writes = Promise.resolve()

    constructor(value, protocols = []) {
      super()
      try {
        this.#url = new URL(value)
      } catch {
        throw invalid('SyntaxError', 12, 'Invalid WebSocket URL')
      }
      if (this.#url.protocol === 'http:') this.#url.protocol = 'ws:'
      if (this.#url.protocol === 'https:') this.#url.protocol = 'wss:'
      if (!['ws:', 'wss:'].includes(this.#url.protocol) || this.#url.href.includes('#') || this.#url.username || this.#url.password) {
        throw invalid('SyntaxError', 12, 'Invalid WebSocket URL')
      }
      if (typeof protocols === 'string') protocols = [protocols]
      if (!Array.isArray(protocols) || protocols.some(name => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) ||
          new Set(protocols.map(name => name.toLowerCase())).size !== protocols.length) {
        throw invalid('SyntaxError', 12, 'Invalid WebSocket protocols')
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
      if (this.#state === WebSocket.CONNECTING) throw invalid('InvalidStateError', 11, 'WebSocket is connecting')
      if (this.#state !== WebSocket.OPEN) return
      const blob = value instanceof Blob
      const binary = blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)
      let content = value
      if (!binary) content = String(value)
      else if (!blob) {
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
      if (code !== 1000 && !(Number.isInteger(code) && code >= 3000 && code <= 4999)) {
        throw invalid('InvalidAccessError', 15, 'Invalid close code')
      }
      if (Buffer.byteLength(reason) > 123) throw invalid('SyntaxError', 12, 'Close reason too long')
      if (this.#state >= WebSocket.CLOSING) return
      this.#state = WebSocket.CLOSING
      if (this.#id) this.#writes.then(() => call('close', this.#id, code, reason)).catch(() => this.#fail())
    }

    get readyState() {
      return this.#state
    }
    get bufferedAmount() {
      return this.#buffered
    }
    get url() {
      return this.#url.href
    }
    get protocol() {
      return this.#protocol
    }
    get extensions() {
      return this.#extensions
    }
    get binaryType() {
      return this.#binary
    }
    set binaryType(value) {
      this.#binary = value === 'arraybuffer' ? value : 'blob'
    }
  }

  constructorNames({ WebSocket, MessageEvent, CloseEvent }, true)
  for (const Type of [WebSocket, MessageEvent, CloseEvent]) {
    for (const name of Object.getOwnPropertyNames(Type.prototype)) {
      if (name !== 'constructor') Object.defineProperty(Type.prototype, name, { enumerable: true })
    }
  }
  for (const type of ['open', 'message', 'error', 'close']) defineEventAttribute(WebSocket.prototype, type)
  for (const [key, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
    Object.defineProperty(WebSocket, key, { value, enumerable: true })
    Object.defineProperty(WebSocket.prototype, key, { value, enumerable: true })
  }
  return { WebSocket, MessageEvent, CloseEvent }
}
