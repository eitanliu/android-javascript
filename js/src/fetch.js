import { Duplex, Readable } from '@jspm/core/nodelibs/stream'
import { performance } from './diagnostics'
import { bodyMimeType, FormData, multipart, parseForm } from './form-data'
import { isValidHeaderName } from './http-server'
import { localResponse } from './local-urls'
import { proxyFor } from './proxy'
import { tlsPolicy } from './tls-context'

export const transportOptions = Symbol('transportOptions')
export const socketOptions = Symbol('socketOptions')
export const httpFields = Symbol('httpFields')
const immutable = new WeakSet()
const networkResponse = Symbol('networkResponse')

function writable(headers) {
  if (immutable.has(headers)) throw new TypeError('immutable')
}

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
    writable(this)
    const name = headerName(key)
    const field = headerValue(value)
    const entries = this.#entries.get(name)
    if (!entries) this.#entries.set(name, [field])
    else if (name === 'set-cookie') entries.push(field)
    else entries[0] += (name === 'cookie' ? '; ' : ', ') + field
  }

  set(key, value) {
    writable(this)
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
    writable(this)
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
const streaming = Symbol('streaming')
const uploadReader = Symbol('uploadReader')

function iterableBody(source) {
  const iterator = source[Symbol.asyncIterator]()
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      while (true) {
        const { done, value } = await iterator.next()
        if (done) {
          controller.close()
          controller.byobRequest?.respond(0)
          return
        }
        const chunk = Buffer.from(value)
        if (!chunk.length) continue
        controller.enqueue(Uint8Array.from(chunk))
        return
      }
    },
    async cancel() {
      await iterator.return?.()
    },
  }, { highWaterMark: 0 })
}

function bodyStream(body, headers) {
  if (body == null) return null
  if (body instanceof ReadableStream) {
    if (body.locked || Readable.isDisturbed(body)) throw new TypeError('Response body object should not be disturbed or locked')
    return body
  }
  if (typeof body[Symbol.asyncIterator] === 'function') return iterableBody(body)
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

// 保留调用方传入的流和读写锁，消费状态与 node:stream 使用同一来源。
class Body {
  #body
  #headers
  constructor(body, headers) {
    this.#headers = new Headers(headers)
    this.#body = bodyStream(body, this.headers)
  }

  get headers() {
    return this.#headers
  }

  get body() {
    return this.#body
  }

  get bodyUsed() {
    return Readable.isDisturbed(this.#body)
  }

  #available() {
    if (this.bodyUsed || this.body?.locked) throw new TypeError('Body already used or locked')
  }

  [copyBody]() {
    this.#available()
    if (!this.body) return null
    const [original, copy] = this.body.tee()
    this.#body = original
    return copy
  }

  [moveBody]() {
    this.#available()
    if (!this.body) return null
    return this.body.pipeThrough(new TransformStream())
  }

  [uploadReader]() {
    this.#available()
    return this.body.getReader()
  }

  async [consume](signal) {
    this.#available()
    if (!this.body) return Buffer.alloc(0)
    const reader = this.body.getReader()
    const cancel = () => reader.cancel(signal.reason).catch(() => {})
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const chunks = []
      while (true) {
        const { value, done } = await reader.read()
        signal?.throwIfAborted()
        if (done) return Buffer.concat(chunks)
        if (!(value instanceof Uint8Array)) throw new TypeError('Received non-Uint8Array chunk')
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
    const bytes = await this[consume]()
    const type = bodyMimeType(this.headers.get('content-type'))?.toString() ?? ''
    return new Blob([bytes], { type })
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
    const address = source.url ?? String(input)
    let url
    try {
      url = new URL(address)
    } catch (cause) {
      cause.code = 'ERR_INVALID_URL'
      throw new TypeError('Failed to parse URL from ' + address, { cause })
    }
    if (url.username || url.password) throw new TypeError('Request URL must not contain credentials')
    const method = String(init.method ?? source.method ?? 'GET')
    if (!isValidHeaderName(method)) throw new TypeError('Invalid HTTP method')
    const upper = method.toUpperCase()
    if (!init[socketOptions] && ['CONNECT', 'TRACE', 'TRACK'].includes(upper)) {
      throw new TypeError('Unsupported HTTP method')
    }
    if (['GET', 'HEAD'].includes(upper) && (init.body ?? source.body) != null) {
      throw new TypeError('GET and HEAD cannot include a body')
    }
    if (init.duplex !== undefined && init.duplex !== 'half') throw new TypeError('Expected duplex to be half')
    const isStream = init.body instanceof ReadableStream || typeof init.body?.[Symbol.asyncIterator] === 'function'
    if (isStream && !init.duplex) {
      throw new TypeError('RequestInit: duplex option is required when sending a body.')
    }
    if (isStream && init.keepalive) throw new TypeError('keepalive')
    super(init.body ?? source[moveBody]?.(), init.headers ?? source.headers)
    this[streaming] = init[streaming] ?? (init.body == null ? source[streaming] : isStream)
    this.url = url.href
    this.method = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'].includes(upper) ? upper : method
    const signal = init.signal === undefined ? source.signal : init.signal
    this.signal = signal == null ? new AbortController().signal : AbortSignal.any([signal])
    this.destination = ''
    this.referrer = init.referrer ?? source.referrer ?? 'about:client'
    this.referrerPolicy = init.referrerPolicy ?? source.referrerPolicy ?? ''
    this.mode = init.mode ?? source.mode ?? 'cors'
    this.credentials = init.credentials ?? source.credentials ?? 'same-origin'
    this.cache = init.cache ?? source.cache ?? 'default'
    this.redirect = init.redirect ?? source.redirect ?? 'follow'
    this.integrity = init.integrity ?? source.integrity ?? ''
    this.keepalive = !!(init.keepalive ?? source.keepalive)
    this.isReloadNavigation = false
    this.isHistoryNavigation = false
  }

  get duplex() {
    return 'half'
  }

  clone() {
    return new Request(this, { body: this[copyBody](), duplex: 'half', [streaming]: this[streaming] })
  }
}

export class Response extends Body {
  constructor(body = null, init = {}) {
    const meta = init[networkResponse]
    const status = meta?.type === 'error' ? 0 : Number(init.status ?? 200)
    if (meta?.type !== 'error' && (!Number.isInteger(status) || status < 200 || status > 599)) {
      throw new RangeError('Invalid response status code ' + status)
    }
    const statusText = String(init.statusText ?? '')
    if (/[^\t\x20-\x7e\x80-\xff]/.test(statusText)) throw new TypeError('Invalid statusText')
    if (body != null && [204, 205, 304].includes(status)) throw new TypeError('Invalid response status code ' + status)
    super(body, init.headers)
    this.url = meta?.url ?? ''
    this.type = meta?.type ?? 'default'
    this.redirected = false
    this.status = status
    this.statusText = statusText
    this.ok = status >= 200 && status < 300
    if (meta) immutable.add(this.headers)
  }

  static error() {
    return new Response(null, { [networkResponse]: { type: 'error' } })
  }

  static json(value, init = {}) {
    const text = JSON.stringify(value)
    if (text === undefined) throw new TypeError('Value is not JSON serializable')
    const headers = new Headers(init.headers)
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    return new Response(text, { ...init, headers })
  }

  static redirect(location, status = 302) {
    const url = new URL(location)
    if (![301, 302, 303, 307, 308].includes(Number(status))) throw new RangeError('Invalid status code ' + status)
    return new Response(null, { status, headers: { location: url.href }, [networkResponse]: {} })
  }

  clone() {
    return new Response(this[copyBody](), {
      status: this.status, statusText: this.statusText, headers: this.headers,
      [networkResponse]: immutable.has(this.headers) ? this : undefined,
    })
  }
}

for (const key of ['error', 'json', 'redirect']) Object.defineProperty(Response, key, { enumerable: true })

// 收到响应头后即可交付 Response。按需向当前脚本会话读取下一块，取消和异常都会释放宿主连接。
function receiveBody(request, id, signal, finish, fields, headers) {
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
    type: 'bytes',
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
        const part = await request('fetchRead', [id, !!fields]).promise
        if (complete) return
        if (part == null || Array.isArray(part)) {
          if (fields && part) fields.trailers = part.flat()
          controller.close()
          controller.byobRequest?.respond(0)
          end(false)
        } else {
          const chunk = Buffer.from(part, 'base64')
          size += chunk.length
          controller.enqueue(Uint8Array.from(chunk))
        }
      } catch (error) {
        if (complete) return
        const expected = headers.get('content-length')
        if (expected !== null && size < Number(expected)) {
          error.name = 'ResponseContentLengthMismatchError'
          error.code = 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH'
        } else if (headers.get('transfer-encoding')?.toLowerCase() === 'chunked') {
          error.name = 'HTTPParserError'
          delete error.code
        }
        controller.error(new TypeError('terminated', { cause: error }))
        await end(true)
      }
    },
    cancel() {
      return end(true)
    },
  }, { highWaterMark: 0 })
}

function contentDecoders(headers, zlib) {
  const encoding = headers.get('content-encoding')
  if (!encoding) return []
  const decoders = []
  for (const name of encoding.toLowerCase().split(',').map(value => value.trim())) {
    if (name === 'gzip' || name === 'x-gzip') decoders.push('Gunzip')
    else if (name === 'deflate') decoders.push('Inflate')
    else if (name === 'br' && zlib.createBrotliDecompress) decoders.push('BrotliDecompress')
    else if (name === 'zstd' && zlib.createZstdDecompress) decoders.push('ZstdDecompress')
    else return []
  }
  return decoders
}

// 按 Content-Encoding 的逆序逐层解码。仅在读取首块后选定 deflate 格式，原始头部和传输长度保持不变。
function decodeBody(source, decoders, zlib, signal, finish) {
  let reader = source.getReader()
  let size = 0
  let cancelled = false
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (cancelled) return
          if (done) {
            controller.close()
            controller.byobRequest?.respond(0)
            finish(size)
            return
          }
          if (!decoders.length) {
            size += value.byteLength
            controller.enqueue(value)
            return
          }
          let name = decoders.pop()
          if (name === 'Inflate' && (value[0] & 15) !== 8) name = 'InflateRaw'
          const codec = zlib['create' + name]({
            flush: zlib.constants.Z_SYNC_FLUSH,
            finishFlush: name === 'BrotliDecompress' ? zlib.constants.BROTLI_OPERATION_FLUSH : zlib.constants.Z_SYNC_FLUSH,
          })
          const pair = Duplex.toWeb(codec)
          codec.write(value)
          reader.releaseLock()
          source = source.pipeThrough(pair)
          reader = source.getReader()
        }
      } catch (error) {
        if (cancelled) return
        finish(size)
        if (signal.aborted) controller.error(signal.reason)
        else if (error instanceof TypeError && error.message === 'terminated') controller.error(error)
        else controller.error(new TypeError('terminated', { cause: error }))
        await reader.cancel(error).catch(() => {})
      }
    },
    cancel(reason) {
      cancelled = true
      finish(size)
      return reader.cancel(reason)
    },
  })
}

async function writeUpload(request, id, reader) {
  while (true) {
    const { done, value } = await reader.read()
    let data = null
    if (!done) {
      const bytes = ArrayBuffer.isView(value)
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : Buffer.from(value)
      if (!bytes.length) continue
      data = bytes.toString('base64')
    }
    await request('fetchWrite', [id, data]).promise
    if (done) return
  }
}

export function createFetch(request, zlib) {
  return async function fetch(input, init) {
    const req = new Request(input, init)
    const signal = req.signal
    signal.throwIfAborted()
    if (req.url.startsWith('data:') || req.url.startsWith('blob:')) {
      const { body, url, ...response } = localResponse(req)
      return new Response(body, { ...response, [networkResponse]: { type: 'basic', url } })
    }
    const startTime = performance.now()
    const policy = req.url.startsWith('https:') ? init?.[transportOptions] ?? tlsPolicy() : null
    const headers = Object.fromEntries(req.headers)
    if (init?.[socketOptions]) {
      for (const [key, value] of Object.entries(init.headers)) {
        if (Array.isArray(value)) headers[key] = key === 'cookie' ? value.join('; ') : value.map(String)
      }
    } else if (req.headers.has('range')) {
      const requested = req.headers.get('accept-encoding')
      headers['accept-encoding'] = requested === null ? 'identity' : requested + ', identity'
    } else if (!req.headers.has('accept-encoding')) {
      headers['accept-encoding'] = req.url.startsWith('https:') && zlib.createBrotliDecompress
        ? 'br, gzip, deflate'
        : 'gzip, deflate'
    }
    const reader = req[streaming] ? req[uploadReader]() : null
    const data = reader ? null : (await req[consume](signal)).toString('base64')
    signal.throwIfAborted()
    const task = request('fetchStream', [
      req.url, req.method, headers, data, proxyFor(req.url, init), policy,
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
      const pending = reader
        ? Promise.all([task.promise, writeUpload(request, task.id, reader)]).then(([head]) => head)
        : task.promise
      const result = await Promise.race([pending, cancelled])
      const empty = req.method === 'HEAD' || [204, 205, 304].includes(result.status)
      const fields = init?.[socketOptions]
        ? { headers: result.headers.flat(), trailers: [], version: result.version } : undefined
      const responseHeaders = new Headers(result.headers)
      let encoded
      const timing = size => performance.markResourceTiming({
        startTime, postRedirectStartTime: startTime, endTime: performance.now(),
        encodedBodySize: encoded ?? size, decodedBodySize: size,
      }, req.url, 'fetch', globalThis, '', { contentType: responseHeaders.get('content-type') }, result.status)
      let body = null
      if (result.stream != null) {
        const decoders = fields ? [] : contentDecoders(responseHeaders, zlib)
        const received = decoders.length ? size => { encoded = size } : timing
        body = receiveBody(request, result.stream, signal, received, fields, responseHeaders)
        if (decoders.length) body = decodeBody(body, decoders, zlib, signal, timing)
      } else {
        if (!empty) body = Buffer.from(result.body, 'base64')
        timing(body?.length ?? 0)
      }
      const response = new Response(body, { ...result, [networkResponse]: { type: 'basic', url: result.url } })
      if (fields) response[httpFields] = fields
      return response
    } catch (error) {
      if (reader) {
        task.cancel()
        reader.cancel(error).catch(() => {})
      }
      if (signal.aborted || !error.code || error.code === 'EACCES') throw error
      if (init?.[socketOptions]) {
        if (error.code === 'UND_ERR_SOCKET') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
        throw error
      }
      if (error.code === 'UND_ERR_SOCKET') error.name = 'SocketError'
      throw new TypeError('fetch failed', { cause: error })
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
}
