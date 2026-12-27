import { Readable, Stream } from '@jspm/core/nodelibs/stream'
import { inspect } from 'node-inspect-extracted'
import { validateHeaderName } from './http-server'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { registerReadable } from './streams'

const requests = new WeakMap()
const sockets = new WeakMap()

function failure(code, message, Type = Error) {
  return Object.assign(new Type(message), { code })
}

// 只包装调用方传入的流。连接属性由其会话提供，不允许通过兼容对象直接读写底层套接字。
function socketFor(stream) {
  if (!sockets.has(stream)) {
    sockets.set(stream, new Proxy(stream, {
      get(target, key) {
        if (['read', 'write', 'pause', 'resume'].includes(key)) {
          throw failure('ERR_HTTP2_NO_SOCKET_MANIPULATION', 'HTTP/2 sockets should not be directly manipulated')
        }
        const owner = key in target ? target : target.session?.socket
        const value = owner?.[key]
        return typeof value === 'function' ? value.bind(owner) : value
      },
    }))
  }
  return sockets.get(stream)
}

export class Http2ServerRequest extends Readable {
  #stream
  #headers
  #raw
  #trailers = {}
  #rawTrailers = []
  #aborted = false
  #complete = false
  #backpressure = false

  constructor(stream, headers, options, rawHeaders) {
    super({ highWaterMark: stream.readableHighWaterMark, autoDestroy: false, emitClose: false })
    this.#stream = stream
    this.#headers = headers
    this.#raw = rawHeaders
    requests.set(stream, this)
    stream.pause()
    stream.on('data', chunk => {
      if (!this.push(chunk)) {
        this.#backpressure = true
        stream.pause()
      }
    })
    stream.on('trailers', (fields, flags, raw) => {
      Object.assign(this.#trailers, fields)
      if (raw) this.#rawTrailers.push(...raw)
    })
    stream.on('timeout', () => this.emit('timeout'))
    // 传输错误属于底层流。请求对象只根据 aborted 和 close 更新生命周期，不重复发出 error。
    stream.on('error', () => {})
    stream.on('aborted', () => {
      this.#aborted = true
      this.emit('aborted')
    })
    stream.once('end', () => {
      this.#complete = true
      this.push(null)
    })
    stream.once('close', () => {
      if (!this.#complete) this.push(null)
      this.#complete = true
      this.emit('close')
    })
  }

  get stream() { return this.#stream }
  get headers() { return this.#headers }
  get rawHeaders() { return this.#raw }
  get trailers() { return this.#trailers }
  get rawTrailers() { return this.#rawTrailers }
  get aborted() { return this.#aborted }
  get complete() { return this.#complete || this.#aborted || !!this.#stream.destroyed }
  get httpVersion() { return '2.0' }
  get httpVersionMajor() { return 2 }
  get httpVersionMinor() { return 0 }
  get socket() { return socketFor(this.#stream) }
  get connection() { return this.socket }
  get method() { return this.#headers[':method'] }
  set method(value) {
    if (typeof value !== 'string') invalidArgumentType('method', 'of type string', value)
    if (!value) throw failure('ERR_INVALID_ARG_VALUE', "The argument 'method' is invalid. Received ''", TypeError)
    this.#headers[':method'] = value
  }
  get authority() { return this.#headers[':authority'] ?? this.#headers.host }
  get scheme() { return this.#headers[':scheme'] }
  get url() { return this.#headers[':path'] }
  set url(value) { this.#headers[':path'] = value }

  _read(size) {
    if (this.#complete || this.#aborted) return
    // 大于当前队列的 read(n) 会先提高水位，此时即使尚未满足 n 也必须继续取数。
    if (!this.#backpressure || this.readableLength < this.readableHighWaterMark) {
      this.#backpressure = false
      this.#stream.resume()
    }
  }
  read(size) {
    const chunk = super.read(size)
    // 消费者实际取走数据之后才能恢复因缓冲区已满而暂停的底层流。
    const capacity = this.readableLength === 0 || this.readableLength < this.readableHighWaterMark
    if (chunk !== null && this.#backpressure && capacity && !this.complete) {
      this.#backpressure = false
      this.#stream.resume()
    }
    return chunk
  }
  setTimeout(ms, callback) {
    this.#stream.setTimeout(ms, callback)
    return this
  }
}

function field(name) {
  if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
  return name.trim().toLowerCase()
}

function checkField(key, value) {
  if (key.startsWith(':')) {
    if ([':status', ':method', ':scheme', ':authority', ':path'].includes(key)) {
      throw failure('ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED', 'Cannot set HTTP/2 pseudo-headers', TypeError)
    }
    if (key !== ':protocol') {
      throw failure('ERR_HTTP2_INVALID_PSEUDOHEADER', '"' + key + '" is an invalid pseudoheader or is used incorrectly', TypeError)
    }
  } else validateHeaderName(key)
  if (value == null) {
    throw failure('ERR_HTTP2_INVALID_HEADER_VALUE', 'Invalid value "' + value + '" for header "' + key + '"', TypeError)
  }
}

let messageWarned = false
function warnStatusMessage() {
  if (messageWarned) return
  messageWarned = true
  process.emitWarning('Status message is not supported by HTTP/2 (RFC7540 8.1.2.4)', 'UnsupportedWarning')
}

function statusError(code) {
  return failure('ERR_HTTP2_STATUS_INVALID', 'Invalid status code: ' + code, RangeError)
}

export class Http2ServerResponse extends Stream {
  #stream
  #headers = Object.create(null)
  #trailers = Object.create(null)
  #status = 200
  #date = true
  #ending = false
  #closed = false

  constructor(stream, options) {
    super(options)
    this.#stream = stream
    this.writable = true
    this.req = requests.get(stream)
    stream.on('drain', () => this.emit('drain'))
    stream.on('timeout', () => this.emit('timeout'))
    stream.on('wantTrailers', () => stream.sendTrailers(this.#trailers))
    stream.once('close', () => {
      this.#closed = true
      this.emit('finish')
      this.emit('close')
    })
  }

  get stream() { return this.#stream }
  get socket() { return this.#closed ? undefined : socketFor(this.#stream) }
  get connection() { return this.socket }
  get headersSent() { return this.#stream.headersSent }
  get writableEnded() { return this.#ending || this.#stream.writableEnded }
  get finished() { return this.writableEnded }
  get writableFinished() { return this.#stream.writableFinished }
  get writableCorked() { return this.#stream.writableCorked }
  get writableHighWaterMark() { return this.#stream.writableHighWaterMark }
  get writableLength() { return this.#stream.writableLength }
  get writableNeedDrain() { return this.#stream.writableNeedDrain }
  get writableObjectMode() { return this.#stream.writableObjectMode }
  get sendDate() { return this.#date }
  set sendDate(value) { this.#date = !!value }
  get statusCode() { return this.#status }
  set statusCode(value) {
    const code = value | 0
    if (code < 100 || code > 599) throw statusError(code)
    if (code < 200) {
      throw failure('ERR_HTTP2_INFO_STATUS_NOT_ALLOWED', 'Informational status codes cannot be used', RangeError)
    }
    this.#status = code
  }
  get statusMessage() {
    warnStatusMessage()
    return ''
  }
  set statusMessage(value) {
    warnStatusMessage()
  }

  #checkHeaders() {
    if (this.headersSent) throw failure('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.')
  }
  getHeader(name) { return this.#headers[field(name)] }
  getHeaderNames() { return Object.keys(this.#headers) }
  hasHeader(name) { return Object.hasOwn(this.#headers, field(name)) }
  getHeaders() { return Object.assign(Object.create(null), this.#headers) }
  removeHeader(name) {
    this.#checkHeaders()
    delete this.#headers[field(name)]
  }
  setHeader(name, value) {
    this.#checkHeaders()
    const key = field(name)
    checkField(key, value)
    if (key === 'connection' && value !== 'trailers') {
      process.emitWarning('The provided connection header is not valid, the value will be dropped from the header and will never be in use.', 'UnsupportedWarning')
      return
    }
    this.#headers[key] = value
  }
  appendHeader(name, value) {
    this.#checkHeaders()
    checkField(field(name), value)
    const prior = this.getHeader(name)
    this.setHeader(name, prior === undefined ? value : [prior, value].flat())
  }
  setTrailer(name, value) {
    const key = field(name)
    checkField(key, value)
    this.#trailers[key] = value
  }
  addTrailers(fields) {
    for (const [name, value] of Object.entries(fields)) this.setTrailer(name, value)
  }
  #respond(endStream) {
    this.#headers[':status'] = this.statusCode
    this.#stream.respond(this.#headers, { endStream, waitForTrailers: true, sendDate: this.sendDate })
  }
  flushHeaders() {
    if (!this.headersSent && !this.#closed) this.#respond(false)
  }
  writeHead(code, message, headers) {
    this.#checkHeaders()
    this.statusCode = code
    if (typeof message !== 'string') headers = message ?? headers
    if (Array.isArray(headers)) {
      const pairs = Array.isArray(headers[0]) ? headers : undefined
      if (!pairs && headers.length % 2) {
        throw failure('ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid. Received " + inspect(headers), TypeError)
      }
      if (pairs) {
        for (const [name, value] of pairs) this.appendHeader(name, value)
      } else {
        for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i], headers[i + 1])
      }
    } else if (headers) {
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
    }
    this.flushHeaders()
    return this
  }
  cork() { this.#stream.cork() }
  uncork() { this.#stream.uncork() }
  write(chunk, encoding, callback) {
    this.flushHeaders()
    return this.#stream.write(chunk, encoding, callback)
  }
  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') {
      callback = chunk
      chunk = undefined
    } else if (typeof encoding === 'function') {
      callback = encoding
      encoding = undefined
    }
    if (this.#ending || this.#closed) return this
    this.#ending = true
    if (!this.headersSent) this.#respond(chunk == null)
    this.#stream.end(chunk, encoding, callback)
    return this
  }
  destroy(error) {
    this.#stream.destroy(error)
  }
  setTimeout(ms, callback) {
    this.#stream.setTimeout(ms, callback)
  }
  writeInformation(code, headers) {
    if (this.headersSent || this.#closed) return false
    if (typeof code !== 'number' || code < 100 || code > 199 || code === 101) throw statusError(code)
    this.#stream.additionalHeaders({ ...headers, ':status': code })
    return true
  }
  writeContinue() {
    return this.writeInformation(100)
  }
  writeEarlyHints(hints) {
    const { link, ...fields } = hints
    const links = Array.isArray(link) ? link : [link]
    if (!links.length) return false
    for (const entry of links) {
      if (typeof entry !== 'string' || !/^<[^>]+>(?:\s*;.*)?$/.test(entry)) {
        throw failure('ERR_INVALID_ARG_VALUE', "The argument 'hints' must be an array or string of format " +
          '"</styles.css>; rel=preload; as=style". Received ' + inspect(entry), TypeError)
      }
    }
    return this.writeInformation(103, { ...fields, Link: links.join(', ') })
  }
  createPushResponse(headers, callback) {
    if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
    this.#stream.pushStream(headers, {}, (error, stream) => {
      if (error) callback(error)
      else callback(null, new Http2ServerResponse(stream))
    })
  }
}

constructorNames({ Http2ServerRequest, Http2ServerResponse })
registerReadable(Http2ServerRequest)
