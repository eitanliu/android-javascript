import { Stream } from '@jspm/core/nodelibs/stream'
import { formatWithOptions } from 'node-inspect-extracted'
import { performance } from './diagnostics'
import { fetchDiagnostics } from './fetch-diagnostics'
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

const headerLists = new WeakMap()
const cursors = new WeakMap()

function headerList(receiver, method, count, required) {
  const list = headerLists.get(receiver)
  if (!list) throw Object.assign(new TypeError('Illegal invocation'), { code: 'ERR_INVALID_THIS' })
  if (count < required) {
    throw new TypeError('Headers.' + method + ': ' + required + ' argument' + (required === 1 ? '' : 's') +
      ' required, but ' + (count ? 'only ' : '') + count + ' found.')
  }
  return list
}

function byteString(input, field) {
  if (typeof input === 'symbol') {
    throw new TypeError(field + ' is a symbol, which cannot be converted to a ByteString.')
  }
  const text = String(input)
  const index = text.search(/[\u0100-\uffff]/)
  if (index >= 0) {
    throw new TypeError('Cannot convert argument to a ByteString because the character at index ' + index +
      ' has a value of ' + text.charCodeAt(index) + ' which is greater than 255.')
  }
  return text
}

function headerName(input, method) {
  const name = byteString(input, 'Headers.' + method + ': name')
  if (!isValidHeaderName(name)) throw new TypeError('Headers.' + method + ': "' + name + '" is an invalid header name.')
  return name
}

function writeHeader(receiver, method, args) {
  const list = headerList(receiver, method, args.length, 2)
  const name = byteString(args[0], 'Headers.' + method + ': name')
  const value = byteString(args[1], 'Headers.' + method + ': value').replace(/^[\t\r\n ]+|[\t\r\n ]+$/g, '')
  if (!isValidHeaderName(name)) throw new TypeError('Headers.' + method + ': "' + name + '" is an invalid header name.')
  const key = name.toLowerCase()
  if (/[\0\r\n]/.test(value)) throw new TypeError('Headers.' + method + ': "' + value + '" is an invalid header value.')
  writable(receiver)
  // 迭代采用小写名，检查对象时保留首次 append 或最后一次 set 使用的大小写。
  const existing = list.fields.get(key)
  if (!existing || method === 'set') list.fields.set(key, { name, values: [value] })
  else if (key === 'set-cookie') existing.values.push(value)
  else existing.values[0] += (key === 'cookie' ? '; ' : ', ') + value
  list.sorted = null
}

// Headers 的游标是当前排序结果中的下标。迭代期间增删字段时重新排序，不回退已消费的下标。
const headerIterator = Object.create(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())), {
  [Symbol.toStringTag]: { value: 'Headers Iterator', configurable: true },
  next: {
    configurable: true, enumerable: true, writable: true,
    value: function next() {
      const cursor = cursors.get(this)
      if (!cursor) throw new TypeError("'next' called on an object that does not implement interface Headers Iterator.")
      const { list, field } = cursor
      list.sorted ??= [...list.fields.keys()].sort().flatMap(key =>
        list.fields.get(key).values.map(value => [key, value]))
      if (cursor.index >= list.sorted.length) return { value: undefined, done: true }
      const row = list.sorted[cursor.index++]
      return { value: field == null ? row.slice() : row[field], done: false }
    },
  },
})

function iterateHeaders(receiver, field) {
  const iterator = Object.create(headerIterator)
  cursors.set(iterator, { list: headerList(receiver), field, index: 0 })
  return iterator
}

export class Headers {
  constructor(init = undefined) {
    const fields = new Map()
    headerLists.set(this, { fields, sorted: null })
    if (init === undefined) return
    if (init == null || (typeof init !== 'object' && typeof init !== 'function')) {
      throw new TypeError('Headers constructor: Argument 1 could not be converted to one of: sequence<sequence<ByteString>>, record<ByteString, ByteString>.')
    }
    const iterator = init[Symbol.iterator]
    if (headerLists.has(init) && iterator === Headers.prototype.entries) {
      for (const [key, { name, values }] of headerLists.get(init).fields) fields.set(key, { name, values: values.slice() })
    } else if (typeof iterator === 'function') {
      let index = 0
      for (const entry of { [Symbol.iterator]: () => iterator.call(init) }) {
        const field = 'Headers constructor: init[' + index++ + ']'
        const object = entry != null && (typeof entry === 'object' || typeof entry === 'function')
        const values = object && entry[Symbol.iterator]
        if (typeof values !== 'function') {
          const label = typeof entry === 'string' ? JSON.stringify(entry) : formatWithOptions({}, entry)
          throw new TypeError(field + (object ? '' : ' (' + label + ')') + ' is not iterable.')
        }
        const pair = Array.from({ [Symbol.iterator]: () => values.call(entry) }, (value, i) =>
          byteString(value, field + '[' + i + ']'))
        if (pair.length !== 2) {
          throw new TypeError('Headers constructor: expected name/value pair to be length 2, found ' + pair.length + '.')
        }
        writeHeader(this, 'append', pair)
      }
    } else {
      for (const name of Reflect.ownKeys(init)) {
        if (typeof name === 'symbol') {
          throw new TypeError('Headers constructor: Key Symbol(' + name.description + ') in init is a symbol, which cannot be converted to a ByteString.')
        }
        const value = byteString(init[name], 'Headers constructor: init[' + JSON.stringify(name) + ']')
        if (name !== '__proto__') writeHeader(this, 'append', [name, value])
      }
    }
  }

  append(key, value) {
    writeHeader(this, 'append', arguments)
  }

  delete(key) {
    const list = headerList(this, 'delete', arguments.length, 1)
    const name = headerName(key, 'delete').toLowerCase()
    writable(this)
    if (list.fields.delete(name)) list.sorted = null
  }

  get(key) {
    const { fields } = headerList(this, 'get', arguments.length, 1)
    return fields.get(headerName(key, 'get').toLowerCase())?.values.join(', ') ?? null
  }

  has(key) {
    const { fields } = headerList(this, 'has', arguments.length, 1)
    return fields.has(headerName(key, 'has').toLowerCase())
  }

  set(key, value) {
    writeHeader(this, 'set', arguments)
  }

  getSetCookie() {
    return headerList(this).fields.get('set-cookie')?.values.slice() ?? []
  }

  keys() {
    return iterateHeaders(this, 0)
  }

  values() {
    return iterateHeaders(this, 1)
  }

  entries() {
    return iterateHeaders(this)
  }

  forEach(fn, receiver = globalThis) {
    headerList(this, 'forEach', arguments.length, 1)
    if (typeof fn !== 'function') {
      throw new TypeError("Failed to execute 'forEach' on 'Headers': parameter 1 is not of type 'Function'.")
    }
    for (const [key, value] of iterateHeaders(this)) fn.call(receiver, value, key, this)
  }

  [Symbol.for('nodejs.util.inspect.custom')](depth, options) {
    const entries = {}
    for (const { name, values } of headerList(this).fields.values()) entries[name] = values.join(', ')
    return 'Headers ' + formatWithOptions({ ...options, depth: options?.depth ?? depth }, entries)
  }
}

for (const key of ['append', 'delete', 'get', 'has', 'set', 'getSetCookie', 'keys', 'values', 'entries', 'forEach']) {
  Object.defineProperty(Headers.prototype, key, { enumerable: true })
}
Object.defineProperty(Headers.prototype, Symbol.iterator, { value: Headers.prototype.entries, writable: true, configurable: true })

const copyBody = Symbol('copyBody')
const moveBody = Symbol('moveBody')
const consume = Symbol('consume')
const streaming = Symbol('streaming')
const uploadReader = Symbol('uploadReader')
const bodyLengths = new WeakMap()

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
    if (body.locked || Stream.Readable.isDisturbed(body)) throw new TypeError('Response body object should not be disturbed or locked')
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
  const blob = body instanceof Blob ? body : new Blob([body])
  const stream = blob.stream()
  bodyLengths.set(stream, blob.size)
  return stream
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
    return Stream.Readable.isDisturbed(this.#body)
  }

  #available() {
    if (this.bodyUsed || this.body?.locked) throw new TypeError('Body already used or locked')
  }

  [copyBody]() {
    this.#available()
    if (!this.body) return null
    const [original, copy] = this.body.tee()
    if (bodyLengths.has(this.body)) {
      bodyLengths.set(original, bodyLengths.get(this.body))
      bodyLengths.set(copy, bodyLengths.get(this.body))
    }
    this.#body = original
    return copy
  }

  [moveBody]() {
    this.#available()
    if (!this.body) return null
    const moved = this.body.pipeThrough(new TransformStream())
    if (bodyLengths.has(this.body)) bodyLengths.set(moved, bodyLengths.get(this.body))
    return moved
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

// 传输结束后仍可取消未读字节。长寿命 AbortSignal 不应持有每个已完成请求的整个响应和诊断数据。
const bufferedBodies = new FinalizationRegistry(({ ref, discard }) => ref.deref()?.removeEventListener('abort', discard))

function keepBufferedAbort(signal, controller) {
  const pending = new WeakRef(controller)
  function discard(event) {
    bufferedBodies.unregister(pending)
    pending.deref()?.error(event.target.reason)
  }
  signal.addEventListener('abort', discard, { once: true })
  bufferedBodies.register(controller, { ref: new WeakRef(signal), discard }, pending)
}

// fetch 按字节流背压预读，诊断订阅者不必先消费正文。HTTP 客户端有自己的预读和背压控制。
function receiveBody(request, id, signal, finish, fields, headers, trace) {
  const highWaterMark = fields ? 0 : Stream.getDefaultHighWaterMark(false)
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
        trace?.fail(signal.reason)
        controller.error(signal.reason)
        end(true)?.catch(() => {})
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    },
    async pull(controller) {
      try {
        const part = await request('fetchRead', [id, !!fields || !!trace]).promise
        if (complete) return
        if (part == null || Array.isArray(part)) {
          if (fields && part) fields.trailers = part.flat()
          trace?.finish(part ?? [])
          if (controller.desiredSize < highWaterMark) keepBufferedAbort(signal, controller)
          controller.close()
          controller.byobRequest?.respond(0)
          end(false)
        } else {
          const chunk = Buffer.from(part, 'base64')
          trace?.receive(chunk)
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
        trace?.fail(error)
        controller.error(new TypeError('terminated', { cause: error }))
        await end(true)
      }
    },
    cancel(reason) {
      trace?.fail(reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return end(true)
    },
  }, { highWaterMark })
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
          // 会话初始化后公开的 Duplex 才安装了与当前 Web Streams 配套的转换方法。
          const pair = Stream.Duplex.toWeb(codec)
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

async function writeUpload(request, id, reader, trace) {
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
    if (done) {
      trace?.sent()
      return
    }
    trace?.send(value)
  }
}

export function createFetch(request, zlib) {
  return async function fetch(input, init = undefined) {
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
    } else {
      headers.accept ??= '*/*'
      headers['accept-language'] ??= '*'
      headers['sec-fetch-mode'] = req.mode
      headers['user-agent'] ??= 'node'
      if (req.headers.has('range')) {
        const requested = req.headers.get('accept-encoding')
        headers['accept-encoding'] = requested === null ? 'identity' : requested + ', identity'
      } else if (!req.headers.has('accept-encoding')) {
        headers['accept-encoding'] = req.url.startsWith('https:') && zlib.createBrotliDecompress
          ? 'br, gzip, deflate'
          : 'gzip, deflate'
      }
    }
    const trace = init?.[socketOptions] ? undefined : fetchDiagnostics(
      req, headers, bodyLengths.get(req.body), headerLists.get(req.headers).fields,
    )
    const reader = req[streaming] ? req[uploadReader]() : null
    let payload
    try {
      payload = reader ? null : await req[consume](signal)
      signal.throwIfAborted()
    } catch (error) {
      trace?.fail(error)
      throw error
    }
    const progress = trace && !reader ? () => trace.sent(payload) : undefined
    const task = request('fetchStream', [
      req.url, req.method, headers, payload?.toString('base64') ?? null, proxyFor(req.url, init), policy,
      init?.[socketOptions] ?? null, !!progress,
    ], undefined, progress)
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
        ? Promise.all([task.promise, writeUpload(request, task.id, reader, trace)]).then(([head]) => head)
        : task.promise
      const result = await Promise.race([pending, cancelled])
      trace?.sent(payload)
      trace?.headers(result)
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
        body = receiveBody(request, result.stream, signal, received, fields, responseHeaders, trace)
        if (decoders.length) body = decodeBody(body, decoders, zlib, signal, timing)
      } else {
        if (!empty) body = Buffer.from(result.body, 'base64')
        trace?.receive(body)
        trace?.finish(result.trailers)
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
      trace?.fail(error)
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
