import { performance } from './diagnostics'
import { isValidHeaderName } from './http-server'
import { proxyFor } from './proxy'
import { tlsPolicy } from './tls-context'

export const transportOptions = Symbol('transportOptions')
export const socketOptions = Symbol('socketOptions')
export const httpFields = Symbol('httpFields')

function headerName(input) {
  const name = String(input)
  if (!isValidHeaderName(name)) throw new TypeError('Invalid header name')
  return name.toLowerCase()
}

function headerValue(input) {
  const value = String(input).replace(/^[\t\r\n ]+|[\t\r\n ]+$/g, '')
  if (/[\0\r\n\u0100-\uffff]/.test(value)) throw new TypeError('Invalid header value')
  return value
}

export class Headers {
  #entries = new Map()

  constructor(init = {}) {
    const entries = init[Symbol.iterator] ? init : Object.entries(init)
    for (const entry of entries) {
      const pair = Array.from(entry)
      if (pair.length !== 2) throw new TypeError('Expected a header pair')
      this.append(pair[0], pair[1])
    }
  }

  append(key, value) {
    const name = headerName(key)
    const field = headerValue(value)
    const entries = this.#entries.get(name)
    if (!entries) this.#entries.set(name, [field])
    else if (name === 'set-cookie') entries.push(field)
    else entries[0] += (name === 'cookie' ? '; ' : ', ') + field
  }

  set(key, value) {
    this.#entries.set(headerName(key), [headerValue(value)])
  }

  get(key) {
    return this.#entries.get(headerName(key))?.join(', ') ?? null
  }

  getSetCookie() {
    return this.#entries.get('set-cookie')?.slice() ?? []
  }

  has(key) {
    return this.get(key) !== null
  }

  delete(key) {
    this.#entries.delete(headerName(key))
  }

  forEach(fn, receiver) {
    for (const [key, value] of this) fn.call(receiver, value, key, this)
  }

  *keys() {
    for (const [key] of this) yield key
  }

  *values() {
    for (const [, value] of this) yield value
  }

  *entries() {
    for (const key of [...this.#entries.keys()].sort()) {
      for (const value of this.#entries.get(key) ?? []) yield [key, value]
    }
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
    const method = String(init.method ?? source.method ?? 'GET')
    if (!isValidHeaderName(method)) throw new TypeError('Invalid HTTP method')
    const upper = method.toUpperCase()
    if (!init[socketOptions] && ['CONNECT', 'TRACE', 'TRACK'].includes(upper)) {
      throw new TypeError('Unsupported HTTP method')
    }
    this.method = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'].includes(upper) ? upper : method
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
    const startTime = performance.now()
    const policy = req.url.startsWith('https:') ? init?.[transportOptions] ?? tlsPolicy() : null
    const headers = Object.fromEntries(req.headers)
    if (init?.[socketOptions]) {
      for (const [key, value] of Object.entries(init.headers)) {
        if (Array.isArray(value)) headers[key] = key === 'cookie' ? value.join('; ') : value.map(String)
      }
    }
    const task = request('fetch', [
      req.url, req.method, headers, req.consume().toString('base64'), proxyFor(req.url, init), policy,
      init?.[socketOptions] ?? null,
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
      const response = new Response(body, result)
      if (init?.[socketOptions]) {
        response[httpFields] = { headers: result.headers.flat(), trailers: result.trailers.flat(), version: result.version }
      }
      performance.markResourceTiming({
        startTime, postRedirectStartTime: startTime, endTime: performance.now(),
        decodedBodySize: body?.length ?? 0,
      }, req.url, 'fetch', globalThis, '', { contentType: response.headers.get('content-type') }, result.status)
      return response
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}
