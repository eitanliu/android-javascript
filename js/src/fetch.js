import { performance } from './diagnostics'
import { FormData, multipart, parseForm } from './form-data'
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

const copyBody = Symbol('copyBody')
const moveBody = Symbol('moveBody')
const consume = Symbol('consume')

function bodyStream(body, headers) {
  if (body == null) return null
  if (body instanceof ReadableStream) {
    if (body.locked) throw new TypeError('Body is locked')
    return body
  }
  if (body instanceof FormData) body = multipart(body)
  let type
  if (body instanceof URLSearchParams) {
    type = 'application/x-www-form-urlencoded;charset=UTF-8'
    body = body.toString()
  } else if (body instanceof Blob) {
    type = body.type
  } else if (!ArrayBuffer.isView(body) && !(body instanceof ArrayBuffer)) {
    type = 'text/plain;charset=UTF-8'
    body = String(body)
  }
  if (type && !headers.has('content-type')) headers.set('content-type', type)
  return body instanceof Blob ? body.stream() : new Blob([body]).stream()
}

// 每个副本独立记录消费状态。字节流在读者请求数据时才向上游读取，锁定读者本身不算消费。
function track(stream) {
  if (!stream) return null
  const state = { used: false }
  let reader
  state.stream = new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      state.used = true
      reader ??= stream.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) {
          controller.close()
          controller.byobRequest?.respond(0)
          return
        }
        if (!(value instanceof Uint8Array)) throw new TypeError('Expected a byte stream')
        if (value.byteLength) {
          controller.enqueue(value)
          return
        }
      }
    },
    cancel(reason) {
      state.used = true
      return reader ? reader.cancel(reason) : stream.cancel(reason)
    },
  })
  // 流刚创建时 pull 会等启动任务完成。Node 从发起 read 起就视为已消费，即使首个分块尚未到达。
  let owner
  Object.defineProperties(state.stream, {
    [Symbol.for('nodejs.stream.disturbed')]: { get: () => state.used },
    getReader: {
      configurable: true, writable: true,
      value: function getReader(...options) {
        const result = ReadableStream.prototype.getReader.apply(this, options)
        if (this !== state.stream || state.used) return result
        owner = result
        const next = result.read
        const byob = result instanceof ReadableStreamBYOBReader
        Object.defineProperty(result, 'read', {
          configurable: true, writable: true,
          value: function read(...args) {
            const valid = !byob || (ArrayBuffer.isView(args[0]) && args[0].byteLength > 0 && args[1] === undefined)
            const pending = next.apply(this, args)
            if (valid && this === owner && state.stream.locked) state.used = true
            return pending
          },
        })
        return result
      },
    },
  })
  return state
}

class Body {
  #state
  constructor(body, headers) {
    this.headers = new Headers(headers)
    this.#state = track(bodyStream(body, this.headers))
  }

  get body() {
    return this.#state?.stream ?? null
  }

  get bodyUsed() {
    return this.#state?.used ?? false
  }

  #available() {
    if (this.bodyUsed || this.body?.locked) throw new TypeError('Body already used or locked')
  }

  [copyBody]() {
    this.#available()
    if (!this.body) return null
    const [original, copy] = this.body.tee()
    this.#state = track(original)
    return copy
  }

  [moveBody]() {
    this.#available()
    if (!this.body) return null
    this.#state.used = true
    return this.body.pipeThrough(new TransformStream())
  }

  async [consume](signal) {
    this.#available()
    if (!this.body) return Buffer.alloc(0)
    this.#state.used = true
    const reader = this.body.getReader()
    const cancel = () => reader.cancel(signal.reason).catch(() => {})
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const chunks = []
      while (true) {
        const { value, done } = await reader.read()
        signal?.throwIfAborted()
        if (done) return Buffer.concat(chunks)
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  async text() {
    return new TextDecoder().decode(await this[consume]())
  }

  async bytes() {
    return Uint8Array.from(await this[consume]())
  }

  async arrayBuffer() {
    return (await this.bytes()).buffer
  }

  async blob() {
    return new Blob([await this[consume]()], { type: this.headers.get('content-type') ?? '' })
  }

  async formData() {
    return parseForm(this.headers.get('content-type'), await this[consume]())
  }

  async json() {
    return JSON.parse(await this.text())
  }
}

export class Request extends Body {
  constructor(input, init = {}) {
    const source = input instanceof Request ? input : {}
    const url = new URL(source.url ?? String(input)).href
    const method = String(init.method ?? source.method ?? 'GET')
    if (!isValidHeaderName(method)) throw new TypeError('Invalid HTTP method')
    const upper = method.toUpperCase()
    if (!init[socketOptions] && ['CONNECT', 'TRACE', 'TRACK'].includes(upper)) {
      throw new TypeError('Unsupported HTTP method')
    }
    if (['GET', 'HEAD'].includes(upper) && (init.body ?? source.body) != null) {
      throw new TypeError('GET and HEAD cannot include a body')
    }
    super(init.body ?? source[moveBody]?.(), init.headers ?? source.headers)
    this.url = url
    this.method = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'].includes(upper) ? upper : method
    this.signal = init.signal ?? source.signal ?? new AbortController().signal
  }

  get duplex() {
    return 'half'
  }

  clone() {
    return new Request(this, { body: this[copyBody]() })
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
    return new Response(this[copyBody](), this)
  }
}

// 收到响应头后即可交付 Response。按需向当前脚本会话读取下一块，取消和异常都会释放宿主连接。
function receiveBody(request, id, signal, finish) {
  let complete = false
  let size = 0
  let abort
  function end(cancelled) {
    if (complete) return
    complete = true
    signal.removeEventListener('abort', abort)
    finish(size)
    if (cancelled) return request('fetchClose', [id]).promise
  }
  return new ReadableStream({
    start(controller) {
      abort = () => {
        controller.error(signal.reason)
        end(true)?.catch(() => {})
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    },
    async pull(controller) {
      try {
        const part = await request('fetchRead', [id]).promise
        if (complete) return
        if (part == null) {
          controller.close()
          end(false)
        } else {
          const chunk = Buffer.from(part, 'base64')
          size += chunk.length
          controller.enqueue(chunk)
        }
      } catch (error) {
        if (complete) return
        controller.error(error)
        await end(true)
      }
    },
    cancel() {
      return end(true)
    },
  }, { highWaterMark: 0 })
}

export function createFetch(request) {
  return async function fetch(input, init) {
    const req = new Request(input, init)
    const signal = req.signal
    signal.throwIfAborted()
    const startTime = performance.now()
    const policy = req.url.startsWith('https:') ? init?.[transportOptions] ?? tlsPolicy() : null
    const headers = Object.fromEntries(req.headers)
    if (init?.[socketOptions]) {
      for (const [key, value] of Object.entries(init.headers)) {
        if (Array.isArray(value)) headers[key] = key === 'cookie' ? value.join('; ') : value.map(String)
      }
    }
    const data = await req[consume](signal)
    signal.throwIfAborted()
    const task = request(init?.[socketOptions] ? 'fetch' : 'fetchStream', [
      req.url, req.method, headers, data.toString('base64'), proxyFor(req.url, init), policy,
      init?.[socketOptions] ?? null,
    ])
    let abort
    const cancelled = new Promise((_, reject) => {
      abort = () => {
        task.cancel()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
    })
    try {
      const result = await Promise.race([task.promise, cancelled])
      const empty = req.method === 'HEAD' || [204, 205, 304].includes(result.status)
      const timing = size => performance.markResourceTiming({
        startTime, postRedirectStartTime: startTime, endTime: performance.now(), decodedBodySize: size,
      }, req.url, 'fetch', globalThis, '', { contentType: new Headers(result.headers).get('content-type') }, result.status)
      let body = null
      if (result.stream != null) {
        body = receiveBody(request, result.stream, signal, timing)
      } else {
        if (!empty) body = Buffer.from(result.body, 'base64')
        timing(body?.length ?? 0)
      }
      const response = new Response(body, result)
      if (init?.[socketOptions]) {
        response[httpFields] = { headers: result.headers.flat(), trailers: result.trailers.flat(), version: result.version }
      }
      return response
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}
