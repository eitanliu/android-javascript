import { MIMEType } from 'whatwg-mimetype'
import { AbortController, Event, EventTarget } from './event-target'
import { constructorNames } from './properties'
import { markAsUncloneable } from './transfer'
import { invalidStreamReceiver } from './web-globals'

const connecting = 0
const open = 1
const closed = 2

function dictionary(value) {
  if (value == null) return {}
  if (typeof value !== 'object' && typeof value !== 'function') {
    throw new TypeError('EventSource constructor: Expected ' + value + ' to be one of: Null, Undefined, Object.')
  }
  return value
}

// 每次响应独立解码。只有空行才提交记录，EOF 后未完成的 data 和 id 不能带入下一次连接。
async function consume(body, state, signal, deliver) {
  const decoder = new TextDecoder()
  let partial = ''
  let cr = false
  let data = []
  let type, id, retry
  function line(value) {
    if (value === '') {
      if (id !== undefined) state.lastEventId = id
      if (retry !== undefined) state.retry = retry
      if (data.length) deliver(type || 'message', data.join('\n'))
      data = []
      type = id = retry = undefined
      return
    }
    if (value.startsWith(':')) return
    const separator = value.indexOf(':')
    const field = separator < 0 ? value : value.slice(0, separator)
    const text = separator < 0 ? '' : value.slice(separator + (value[separator + 1] === ' ' ? 2 : 1))
    if (field === 'data') data.push(text)
    else if (field === 'event') type = text
    else if (field === 'id' && !text.includes('\0')) id = text
    else if (field === 'retry' && /^\d+$/.test(text)) retry = Number(text)
  }
  for await (const bytes of body) {
    const chunk = decoder.decode(bytes, { stream: true })
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]
      if (char === '\r' || char === '\n') {
        if (!(cr && char === '\n')) {
          line(partial + chunk.slice(start, i))
          if (signal.aborted) return
          partial = ''
        }
        start = i + 1
      }
      cr = char === '\r'
    }
    partial += chunk.slice(start)
  }
}

// 只由宿主显式启用。保存本会话的传输入口，重连和重定向仍逐次经过同一套来源授权。
export function installEventSource() {
  const { fetch, MessageEvent, URL } = globalThis
  let warned = false

  class EventSource extends EventTarget {
    #url
    #target
    #withCredentials
    #readyState = connecting
    #state
    #timer
    #controller = new AbortController()
    #events = { open: null, error: null, message: null }

    constructor(input, options = {}) {
      super()
      if (!arguments.length) throw new TypeError('EventSource constructor: 1 argument required, but 0 found.')
      if (!warned) {
        warned = true
        process.emitWarning('EventSource is experimental, expect them to change at any time.', { code: 'UNDICI-ES' })
      }
      const address = ''.concat(input)
      options = dictionary(options)
      const { dispatcher, node } = options
      const { dispatcher: custom, reconnectionTime = 3000 } = dictionary(node)
      this.#state = { lastEventId: '', retry: Math.trunc(Number(reconnectionTime)) || 0 }
      this.#withCredentials = !!options.withCredentials
      try {
        this.#target = new URL(address)
        this.#url = this.#target.href
      } catch {
        throw new DOMException('TypeError: Invalid URL', 'SyntaxError')
      }
      if (custom != null || dispatcher != null) {
        throw new DOMException('Custom EventSource dispatchers are unavailable', 'NotSupportedError')
      }
      markAsUncloneable(this)
      this.#connect()
    }

    get readyState() {
      if (!(#readyState in Object(this))) invalidStreamReceiver(this, 'readyState')
      return this.#readyState
    }
    get url() {
      if (!(#url in Object(this))) invalidStreamReceiver(this, 'url')
      return this.#url
    }
    get withCredentials() {
      if (!(#withCredentials in Object(this))) invalidStreamReceiver(this, 'withCredentials')
      return this.#withCredentials
    }

    async #connect() {
      const { signal } = this.#controller
      const headers = { accept: 'text/event-stream', pragma: 'no-cache', 'cache-control': 'no-cache' }
      const id = this.#state.lastEventId
      if (id && !/[\0-\x08\x0a-\x1f\x7f]/.test(id)) headers['last-event-id'] = Buffer.from(id).toString('latin1')
      let url = this.#target
      let awaitingHeaders = false
      try {
        for (let redirects = 0; !signal.aborted; redirects++) {
          url.hash = ''
          awaitingHeaders = true
          const response = await fetch(url, {
            signal, headers, cache: 'no-store', redirect: 'manual',
            credentials: this.#withCredentials ? 'omit' : 'same-origin',
          })
          awaitingHeaders = false
          if (signal.aborted) return
          const location = response.headers.get('location')
          if (location !== null && [301, 302, 303, 307, 308].includes(response.status)) {
            await response.body?.cancel()
            const next = new URL(location, url)
            if (redirects === 20 || !['http:', 'https:'].includes(next.protocol)) break
            url = next
            continue
          }
          if (response.status !== 200 || MIMEType.parse(response.headers.get('content-type'))?.essence !== 'text/event-stream') {
            this.#fail()
            return
          }
          // url 对脚本保留构造参数，重连则直接使用最近一次成功响应的地址。
          this.#target = url
          this.#readyState = open
          this.dispatchEvent(new Event('open'))
          if (!signal.aborted && response.body) {
            await consume(response.body, this.#state, signal, (type, data) => {
              this.dispatchEvent(new MessageEvent(type, { data, origin: url.origin, lastEventId: this.#state.lastEventId }))
            })
          }
          break
        }
      } catch (error) {
        if (signal.aborted) {
          // Node 在响应头到达前取消连接会异步通知一次 error。已打开的流主动关闭时不再通知。
          if (awaitingHeaders) this.dispatchEvent(new Event('error'))
          return
        }
        // 整个会话未授予网络时，桥返回普通错误。来源被拒绝时使用 EACCES。两者都不能自动重试。
        if (error.code === 'EACCES' || error.cause?.code === 'EACCES' || error.message === 'Network access denied') {
          this.#fail()
          return
        }
      }
      if (signal.aborted) return
      this.#readyState = connecting
      this.dispatchEvent(new Event('error'))
      if (!signal.aborted) this.#timer = setTimeout(() => this.#connect(), this.#state.retry).unref()
    }

    #fail() {
      this.close()
      this.dispatchEvent(new Event('error'))
    }

    close() {
      if (!Function.prototype[Symbol.hasInstance].call(EventSource, this)) {
        throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' })
      }
      if (!(#readyState in this)) invalidStreamReceiver(this, 'readyState')
      if (this.#readyState === closed) return
      this.#readyState = closed
      clearTimeout(this.#timer)
      this.#controller.abort()
    }

    static {
      for (const type of ['open', 'message', 'error']) {
        const key = 'on' + type
        const attributes = {
          get [key]() {
            'use strict'
            if (!(#events in Object(this))) invalidStreamReceiver(this, 'events')
            return this.#events[type]
          },
          set [key](value) {
            'use strict'
            if (!(#events in Object(this))) invalidStreamReceiver(this, 'events')
            const before = this.#events[type]
            if (before) this.removeEventListener(type, before)
            const next = typeof value === 'function' || typeof value === 'object' ? value : null
            if (next) this.addEventListener(type, next)
            this.#events[type] = next
          },
        }
        Object.defineProperty(this.prototype, key, Object.getOwnPropertyDescriptor(attributes, key))
      }
    }
  }
  constructorNames({ EventSource })
  for (const name of ['readyState', 'url', 'withCredentials', 'close']) {
    Object.defineProperty(EventSource.prototype, name, { enumerable: true })
  }
  for (const [key, value] of Object.entries({ CONNECTING: connecting, OPEN: open, CLOSED: closed })) {
    Object.defineProperty(EventSource, key, { value, enumerable: true })
    Object.defineProperty(EventSource.prototype, key, { value, enumerable: true })
  }
  Object.defineProperty(globalThis, 'EventSource', { value: EventSource, configurable: true, writable: true })
}
