import { performance } from './diagnostics'
import { proxyFor } from './proxy'
import { tlsPolicy } from './tls-context'

export const transportOptions = Symbol('transportOptions')
export const socketOptions = Symbol('socketOptions')

export class Headers {
  #entries = new Map()

  constructor(init = {}) {
    const entries = init[Symbol.iterator] ? init : Object.entries(init)
    for (const [key, value] of entries) this.append(key, value)
  }

  append(key, value) {
    this.set(key, this.has(key) ? this.get(key) + ', ' + value : value)
  }

  set(key, value) {
    this.#entries.set(String(key).toLowerCase(), String(value).trim())
  }

  get(key) {
    return this.#entries.get(String(key).toLowerCase()) ?? null
  }

  has(key) {
    return this.get(key) !== null
  }

  delete(key) {
    this.#entries.delete(String(key).toLowerCase())
  }

  forEach(fn, receiver) {
    this.#entries.forEach((value, key) => fn.call(receiver, value, key, this))
  }

  keys() {
    return this.#entries.keys()
  }

  values() {
    return this.#entries.values()
  }

  entries() {
    return this.#entries.entries()
  }

  [Symbol.iterator]() {
    return this.entries()
  }
}

class Body {
  constructor(body, headers) {
    this.headers = new Headers(headers)
    this.bodyUsed = false
    if (body instanceof URLSearchParams) {
      if (!this.headers.has('content-type')) {
        this.headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8')
      }
      body = body.toString()
    }
    if (typeof body === 'string' && !this.headers.has('content-type')) {
      this.headers.set('content-type', 'text/plain;charset=UTF-8')
    }
    this.bytes = null
    if (body != null) {
      if (ArrayBuffer.isView(body)) body = new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      else if (body instanceof ArrayBuffer) body = new Uint8Array(body)
      this.bytes = Buffer.from(body)
    }
  }

  consume() {
    if (this.bytes === null) return Buffer.alloc(0)
    if (this.bodyUsed) throw new TypeError('Body already used')
    this.bodyUsed = true
    return this.bytes
  }

  async text() {
    return this.consume().toString('utf8')
  }

  async arrayBuffer() {
    return Uint8Array.from(this.consume()).buffer
  }

  async json() {
    return JSON.parse(await this.text())
  }
}

export class Request extends Body {
  constructor(input, init = {}) {
    const source = input instanceof Request ? input : {}
    const body = init.body ?? source.bytes
    super(body, init.headers ?? source.headers)
    this.url = new URL(source.url ?? String(input)).href
    this.method = String(init.method ?? source.method ?? 'GET').toUpperCase()
    this.signal = init.signal ?? source.signal ?? new AbortController().signal
    if (['GET', 'HEAD'].includes(this.method) && this.bytes !== null) {
      throw new TypeError('GET and HEAD cannot include a body')
    }
    if (init.body == null && source.bytes != null) source.consume()
  }

  clone() {
    if (this.bodyUsed) throw new TypeError('Body already used')
    return new Request(this, { body: this.bytes })
  }
}

export class Response extends Body {
  constructor(body, init = {}) {
    super(body, init.headers)
    this.url = init.url ?? ''
    this.status = init.status ?? 200
    this.statusText = init.statusText ?? ''
    this.ok = this.status >= 200 && this.status < 300
  }

  clone() {
    if (this.bodyUsed) throw new TypeError('Body already used')
    return new Response(this.bytes, this)
  }
}

export function createFetch(request) {
  return async function fetch(input, init) {
    const req = new Request(input, init)
    const signal = req.signal
    const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    if (signal.aborted) throw aborted
    if (req.bytes?.length > 1024 * 1024) throw new RangeError('Request body too large')
    const startTime = performance.now()
    const policy = req.url.startsWith('https:') ? init?.[transportOptions] ?? tlsPolicy() : null
    const task = request('fetch', [
      req.url, req.method, Object.fromEntries(req.headers), req.consume().toString('base64'), proxyFor(req.url, init), policy,
      init?.[socketOptions] ?? {},
    ])
    let abort
    const cancelled = new Promise((_, reject) => {
      abort = () => {
        task.cancel()
        reject(aborted)
      }
      signal.addEventListener('abort', abort, { once: true })
    })
    try {
      const result = await Promise.race([task.promise, cancelled])
      const empty = req.method === 'HEAD' || [204, 205, 304].includes(result.status)
      const body = empty ? null : Buffer.from(result.body, 'base64')
      performance.markResourceTiming({
        startTime, postRedirectStartTime: startTime, endTime: performance.now(),
        decodedBodySize: body?.length ?? 0,
      }, req.url, 'fetch', globalThis, '', { contentType: result.headers['content-type'] }, result.status)
      return new Response(body, result)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}
