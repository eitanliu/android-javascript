import { HTTPParser } from 'http-parser-js'
import { formatWithOptions } from 'node-inspect-extracted'
import { Readable, Stream } from '@jspm/core/nodelibs/stream'
import { disposeListener, enumerableMethods, serverApi, serverOptions } from './server'
import { constructorNames } from './properties'
import { beginTiming } from './diagnostics'
import { invalidArgumentType } from './platform-operations'
import { registerReadable } from './streams'

const STATUS_CODES = NODE_HTTP_STATUS_CODES
// 解析器按下标识别 CONNECT 等方法。只追加新版方法，公开列表保持构建目标的顺序。
const methods = NODE_HTTP_METHODS
for (const method of methods) {
  if (!HTTPParser.methods.includes(method)) HTTPParser.methods.push(method)
}
export const maxHeaders = 16 * 1024
const idle = []
let maxIdle = 1000

// Node 24 按原始名称和值的成对数量验收。主报头、信息响应和尾部字段分别计数。
export function checkHeaderCount(fields, maximum) {
  const limit = typeof maximum === 'number' ? maximum << 1 : 2000
  if (limit > 0 && fields.length > limit) {
    throw Object.assign(new Error('Parse Error: Header overflow'), { code: 'HPE_HEADER_OVERFLOW', reason: 'Header overflow' })
  }
}

export function httpInteger(name, value) {
  if (value === undefined) return
  if (typeof value !== 'number') throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new RangeError('Invalid ' + name), { code: 'ERR_OUT_OF_RANGE' })
  }
  return value
}

function setMaxIdleHTTPParsers(limit) {
  if (typeof limit !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isSafeInteger(limit) || limit < 1) throw Object.assign(new RangeError('Invalid parser count'), { code: 'ERR_OUT_OF_RANGE' })
  maxIdle = limit
  if (idle.length > limit) idle.length = limit
}

export function isValidHeaderName(name) {
  return typeof name === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
}

function isValidHeaderValue(value, options) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
    invalidArgumentType('options', 'of type object', options)
  }
  const validation = options?.httpValidation
  if (validation !== undefined && validation !== 'strict' && validation !== 'relaxed') {
    throw Object.assign(new TypeError('Invalid options.httpValidation'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  if (value === undefined || typeof value === 'symbol') return false
  return !invalidHeaderChar(value, validation === 'relaxed')
}

// 正则按字符串语义取值一次。提前执行加法会先尝试 valueOf，可能校验到另一个值。
function invalidHeaderChar(value, lenient) {
  return lenient ? /[\0\r\n\u0100-\uffff]/.test(value) : /[^\t\x20-\x7e\x80-\xff]/.test(value)
}

// 每种错误共享原型。code 可写，但错误的字符串表示始终使用创建时的错误码。
function httpError(Base, code) {
  class HttpError extends Base {
    constructor(message) {
      const deferred = typeof message === 'function'
      super(deferred ? undefined : message)
      this.code = code
      if (deferred) Object.defineProperty(this, 'message', { value: message(), configurable: true, writable: true })
      if (Base === Error && typeof this.stack === 'string') {
        this.stack = this.stack.replace(/^[^\n]*/, () => this.toString())
      }
    }
    toString() {
      return this.name + ' [' + code + ']: ' + this.message
    }
  }
  Object.defineProperty(HttpError.prototype, 'constructor', { get: () => Base })
  if (Base === Error) return HttpError
  class WithoutStack extends HttpError {
    constructor(message) {
      super(message)
      this.stack = this.toString()
    }
  }
  Object.defineProperty(WithoutStack.prototype, 'constructor', { get: () => Base })
  return WithoutStack
}

const InvalidToken = httpError(TypeError, 'ERR_INVALID_HTTP_TOKEN')
const InvalidValue = httpError(TypeError, 'ERR_HTTP_INVALID_HEADER_VALUE')
const InvalidChar = httpError(TypeError, 'ERR_INVALID_CHAR')
const NullChunk = httpError(TypeError, 'ERR_STREAM_NULL_VALUES')
const CannotPipe = httpError(Error, 'ERR_STREAM_CANNOT_PIPE')
const MethodNotImplemented = httpError(Error, 'ERR_METHOD_NOT_IMPLEMENTED')
const ContentLengthMismatch = httpError(Error, 'ERR_HTTP_CONTENT_LENGTH_MISMATCH')

// 公开包装器从调用处捕获堆栈；withoutStackTrace 共享同一份参数校验而不创建多余的堆栈帧。
function headerValidator(name, check) {
  function validate(...args) {
    try {
      check(...args)
    } catch (error) {
      if (Error.stackTraceLimit) {
        Error.captureStackTrace?.(error, validate)
        if ((error instanceof InvalidToken || error instanceof InvalidValue || error instanceof InvalidChar) &&
            typeof error.stack === 'string') {
          error.stack = error.stack.replace(/^TypeError:/, () => 'TypeError [' + error.code + ']:')
        }
      }
      throw error
    }
  }
  Object.defineProperty(validate, 'name', { value: name })
  validate.withoutStackTrace = check
  return validate
}

export const validateHeaderName = headerValidator('validateHeaderName', (name, label) => {
  if (!isValidHeaderName(name)) {
    throw new InvalidToken(formatWithOptions({}, '%s must be a valid HTTP token ["%s"]', label || 'Header name', name))
  }
})

export const validateHeaderValue = headerValidator('validateHeaderValue', (name, value, lenient) => {
  if (value === undefined) throw new InvalidValue(formatWithOptions({}, 'Invalid value "undefined" for header "%s"', name))
  if (invalidHeaderChar(value, lenient)) {
    throw new InvalidChar(() => `Invalid character in header content ["${name}"]`)
  }
})

function checkHeader(name, value) {
  validateHeaderName(name)
  validateHeaderValue(name, value)
}

function sent(action) {
  throw Object.assign(new Error('Cannot ' + action + ' headers after they are sent to the client'), {
    code: 'ERR_HTTP_HEADERS_SENT',
  })
}

const singleFields = new Set([
  'age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host',
  'if-modified-since', 'if-unmodified-since', 'last-modified', 'location', 'max-forwards',
  'proxy-authorization', 'referer', 'retry-after', 'server', 'user-agent',
])

export function addHttpFields(raw, headers, joinDuplicates, request = false) {
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase()
    const value = raw[i + 1]
    checkHeader(name, value)
    if (name === 'set-cookie') (headers[name] ??= []).push(value)
    else if (headers[name] === undefined) headers[name] = value
    else if (request && ['content-length', 'transfer-encoding'].includes(name)) throw new Error('Duplicate header')
    else if (joinDuplicates || !singleFields.has(name)) headers[name] += (name === 'cookie' ? '; ' : ', ') + value
  }
}

export class IncomingMessage extends Readable {
  #controller = new AbortController()
  #headers = Object.create(null)
  #trailers = Object.create(null)
  #distinctHeaders
  #distinctTrailers

  constructor(socket, info = undefined, joinDuplicates = false) {
    super({ read() {}, highWaterMark: socket?.readableHighWaterMark })
    this.socket = socket
    this.rawHeaders = []
    this.rawTrailers = []
    this.complete = false
    this.aborted = false
    this.url = ''
    this.method = null
    this.httpVersion = this.httpVersionMajor = this.httpVersionMinor = null
    this.statusCode = this.statusMessage = null
    // 服务端连接统一管理未完成的请求。不能让每条流水线请求都保留一个 close 监听器。
    if (socket && !info) {
      const disconnected = () => {
        if (!this.complete) this.#controller.abort()
      }
      socket.once('close', disconnected)
      this.once('end', () => socket.off('close', disconnected))
    }
    if (!info) return
    this.method = HTTPParser.methods[info.method]
    this.url = info.url
    this.httpVersionMajor = info.versionMajor
    this.httpVersionMinor = info.versionMinor
    this.httpVersion = info.versionMajor + '.' + info.versionMinor
    this.rawHeaders = info.headers
    addHttpFields(this.rawHeaders, this.headers, joinDuplicates, true)
    if (this.httpVersion === '1.1' && !this.headers.host) throw new Error('Missing Host')
    const length = this.headers['content-length']
    const transfer = this.headers['transfer-encoding']
    if (transfer !== undefined && (length !== undefined || transfer.toLowerCase() !== 'chunked')) {
      throw new Error('Unsupported transfer encoding')
    }
    if (length !== undefined && !/^\d+$/.test(length)) throw new Error('Invalid Content-Length')
  }

  get connection() {
    return this.socket
  }
  set connection(value) {
    this.socket = value
  }
  get signal() {
    return this.#controller.signal
  }
  get headers() {
    return this.#headers
  }
  set headers(value) {
    this.#headers = value
  }
  get trailers() {
    return this.#trailers
  }
  set trailers(value) {
    this.#trailers = value
  }
  get headersDistinct() {
    return this.#distinctHeaders ??= distinct(this.rawHeaders)
  }
  set headersDistinct(value) {
    this.#distinctHeaders = value
  }
  get trailersDistinct() {
    return this.#distinctTrailers ??= distinct(this.rawTrailers)
  }
  set trailersDistinct(value) {
    this.#distinctTrailers = value
  }
  setTimeout(ms, callback) {
    if (callback) this.on('timeout', callback)
    if (this.socket) this.socket.setTimeout(ms, () => this.emit('timeout'))
    else this.req?.setTimeout(ms)
    return this
  }

  _destroy(error, done) {
    if ((!this.complete || !this.readableEnded) && !this.aborted) {
      this.aborted = true
      this.emit('aborted')
      this.#controller.abort()
    }
    const finish = reason => done(this.listenerCount('error') ? reason : null)
    // 提前结束读取时也要收回承载该消息的连接，等套接字的完成事件后再通知消息监听器。
    if (this.aborted && this.socket && !this.socket.destroyed) {
      const socket = this.socket
      const cleanup = Stream.finished(socket, failure => {
        cleanup()
        process.nextTick(finish, failure?.code === 'ERR_STREAM_PREMATURE_CLOSE' ? error : failure || error)
      })
      socket.destroy(error)
    } else if (error || this.aborted) process.nextTick(finish, error)
    else done()
  }
}

function distinct(raw) {
  const result = Object.create(null)
  for (let i = 0; i < raw.length; i += 2) (result[raw[i].toLowerCase()] ??= []).push(raw[i + 1])
  return result
}

// HTTP 只接受字符串和字节数组。先校验再生成报头，失败时保留后续正常写入的能力。
function checkChunk(value) {
  if (value === null) throw new NullChunk('May not write null values to stream')
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
    invalidArgumentType('chunk', 'of type string or an instance of Buffer or Uint8Array', value)
  }
}

// Node 的 HTTP 输出消息本身是 Stream。实际写入沿用会话的 Writable 队列，统一处理背压、回调和收尾。
const pendingInformation = new WeakMap()

function bodyless(message) {
  const status = message.statusCode
  return message.req?.method === 'HEAD' || status < 200 || status === 204 || status === 304
}

export class OutgoingMessage extends Stream {
  _fields = new Map()
  _trailers = []
  #names = new Map()
  #sent = false
  #socket = null
  #queue
  #release
  #checkedBytes = 0
  #declaredLength
  #transferEncoding

  constructor(options) {
    super(options)
    this.writable = true
    this.destroyed = false
    this.finished = false
    this.strictContentLength = false
    this.chunkedEncoding = false
    this.shouldKeepAlive = true
    this.useChunkedEncodingByDefault = true
    this.sendDate = false
    this.#queue = new Stream.Writable({
      autoDestroy: options?.autoDestroy,
      highWaterMark: options?.highWaterMark,
      write: (data, encoding, done) => this._write ? this._write(data, encoding, done) : this.#writeDirect(data, done),
      final: done => this._final ? this._final(done) : this.#writeDirect(Buffer.alloc(0), done),
      destroy: (error, done) => {
        this.destroyed = true
        if (this._destroy) this._destroy(error, done)
        else done(error)
      },
    })
    for (const event of ['drain', 'prefinish', 'finish', 'error']) {
      this.#queue.on(event, (...args) => this.emit(event, ...args))
    }
    this.#queue.on('close', () => {
      if (!this.#release) this.emit('close')
    })
  }
  get errored() {
    return this.#release ? this.#release.error : this.#queue.errored
  }
  get closed() {
    return this.#release ? this.#release.closed : this.#queue.closed
  }
  get writableFinished() {
    return this.#queue.writableFinished
  }
  get writableObjectMode() {
    return this.#queue.writableObjectMode
  }
  get writableLength() {
    return this.#queue.writableLength + (this.socket?.writableLength ?? 0) + (pendingInformation.get(this) ?? 0)
  }
  get writableHighWaterMark() {
    return this.socket?.writableHighWaterMark ?? this.#queue.writableHighWaterMark
  }
  get writableCorked() {
    return this.#queue.writableCorked
  }
  get writableEnded() {
    return this.finished
  }
  get writableNeedDrain() {
    return !this.destroyed && !this.finished && this.#queue.writableNeedDrain
  }
  cork() {
    this.#queue.cork()
  }
  uncork() {
    this.#queue.uncork()
  }
  // 仅定制隐式报头的派生类可向调用方提供的 Writable 交付正文。
  #writeDirect(data, done) {
    if (this.socket) this.socket.write(data, done)
    else this.once('socket', socket => {
      if (!this.destroyed) socket.write(data, done)
    })
  }
  // 在放入 Writable 队列前同步核对。失败的分块不占用已提交字节数，调用方仍可补齐响应。
  #checkLength(data, encoding, ending) {
    if (!this.strictContentLength || this.finished || this.destroyed || bodyless(this)) return
    const size = typeof data === 'string' ? Buffer.byteLength(data, typeof encoding === 'string' ? encoding : undefined)
      : data?.byteLength ?? 0
    const total = this.#checkedBytes + size
    const length = this.#declaredLength ?? this.getHeader('content-length')
    if (length !== undefined && !this.chunkedEncoding && !this.#transferEncoding && !this.hasHeader('transfer-encoding')) {
      const expected = Number(length)
      if (ending ? total !== expected : this.headersSent && total > expected) {
        if (!this.headersSent) this._markHeadersSent()
        throw new ContentLengthMismatch("Response body's content-length of " + total +
          ' byte(s) does not match the content-length of ' + expected + ' byte(s) set in header')
      }
    }
    this.#checkedBytes = total
  }
  write(data, encoding, callback) {
    checkChunk(data)
    if (!this._write && !this.destroyed && !this.finished) this._implicitHeader()
    this.#checkLength(data, encoding, false)
    return this.#queue.write(data, encoding, callback)
  }
  end(data, encoding, callback) {
    if (data && typeof data !== 'function') checkChunk(data)
    if (!this._final && !this.finished) this._implicitHeader()
    this.#checkLength(data, encoding, true)
    this.finished = true
    this.#queue.end(data || undefined, encoding, callback)
    return this
  }
  destroy(error) {
    if (this.destroyed) return this
    this.destroyed = true
    // 客户端请求自有取消流程。普通出站消息把错误交给已绑定的套接字，不能重复发出 error。
    if (this._destroy) {
      this.#queue.destroy(error)
      return this
    }
    const socket = this.socket
    this.#release = { error, closed: false }
    const close = () => {
      if (this.#release.closed || socket && socket._httpMessage !== this) return
      this.#release.closed = true
      this.emit('close')
    }
    this.#queue.destroy()
    if (socket && !socket.destroyed) {
      if (socket._httpMessage === this) socket.once('close', close)
      socket.destroy(error)
    } else process.nextTick(close)
    return this
  }
  pipe() {
    this.emit('error', new CannotPipe('Cannot pipe, not readable'))
  }
  [Symbol.for('nodejs.rejection')](error, event) {
    this.destroy(error)
  }

  get headersSent() {
    return this.#sent
  }
  _markHeadersSent(length, transfer) {
    if (this.#sent) return
    this.#declaredLength = length ?? this.getHeader('content-length')
    this.#transferEncoding = transfer ?? this.getHeader('transfer-encoding')
    if (!bodyless(this)) {
      this.chunkedEncoding = this.#transferEncoding !== undefined
        ? /\bchunked\b/i.test(this.#transferEncoding)
        : !this.finished && this.#declaredLength === undefined && this.useChunkedEncodingByDefault
    }
    this.#sent = true
  }
  get socket() {
    return this.#socket
  }
  set socket(value) {
    this.#socket = value
  }
  get connection() {
    return this.socket
  }
  set connection(value) {
    this.socket = value
  }
  setTimeout(ms, callback) {
    if (callback) this.on('timeout', callback)
    this.socket?.setTimeout(ms, () => this.emit('timeout'))
    return this
  }

  setHeader(name, value) {
    if (this._header || this.headersSent) sent('set')
    validateHeaderName(name)
    for (const part of Array.isArray(value) ? value : [value]) validateHeaderValue(name, part)
    this._fields.set(name.toLowerCase(), value)
    this.#names.set(name.toLowerCase(), name)
    return this
  }

  setHeaders(headers) {
    if (this.headersSent) sent('set')
    if (Array.isArray(headers) || typeof headers?.keys !== 'function' || typeof headers.get !== 'function') {
      invalidArgumentType('headers', 'an instance of Headers or Map', headers)
    }
    // Set-Cookie 的 Expires 本身可以包含逗号。保留独立条目和原始顺序，不拆分合并后的字符串。
    const cookies = []
    let hasCookies = false
    for (const { 0: name, 1: value } of headers) {
      if (name === 'set-cookie') {
        hasCookies = true
        if (Array.isArray(value)) cookies.push(...value)
        else cookies.push(value)
      } else this.setHeader(name, value)
    }
    if (hasCookies) this.setHeader('set-cookie', cookies)
    return this
  }

  appendHeader(name, value) {
    if (this.headersSent) sent('append')
    checkHeader(name, value)
    const key = name.toLowerCase()
    if (!this._fields.has(key)) return this.setHeader(name, value)
    const current = this._fields.get(key)
    const values = Array.isArray(current) ? current : [current]
    if (Array.isArray(value)) values.push(...value)
    else values.push(value)
    if (values !== current) this._fields.set(key, values)
    return this
  }

  getHeader(name) {
    if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
    return this._fields.get(name.toLowerCase())
  }

  getHeaders() {
    return Object.assign(Object.create(null), Object.fromEntries(this._fields))
  }

  getHeaderNames() {
    return [...this._fields.keys()]
  }

  getRawHeaderNames() {
    return [...this.#names.values()]
  }

  hasHeader(name) {
    if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
    return this._fields.has(name.toLowerCase())
  }

  removeHeader(name) {
    if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
    if (this.headersSent) sent('remove')
    this._fields.delete(name.toLowerCase())
    this.#names.delete(name.toLowerCase())
  }

  addTrailers(headers) {
    const fields = Array.isArray(headers) ? headers : Object.entries(headers)
    const result = []
    for (const [key, value] of fields) {
      validateHeaderName(key, 'Trailer name')
      if (['content-length', 'transfer-encoding', 'host', 'connection', 'proxy-authorization'].includes(key.toLowerCase())) {
        throw Object.assign(new Error('Invalid trailer field'), { code: 'ERR_HTTP_TRAILER_INVALID' })
      }
      for (const part of Array.isArray(value) ? value : [value]) {
        const text = '' + part
        if (!isValidHeaderValue(text)) throw new InvalidChar(() => `Invalid character in trailer content ["${key}"]`)
        result.push(key, text)
      }
    }
    this._trailers = result
  }

  _implicitHeader() {
    throw new MethodNotImplemented('The _implicitHeader() method is not implemented')
  }
  flushHeaders() {
    this._implicitHeader()
    if (!this._write) this.#queue.write(Buffer.alloc(0))
  }
}

export function chunkFrame(data) {
  return Buffer.concat([Buffer.from(data.length.toString(16) + '\r\n'), data, Buffer.from('\r\n')])
}

export function trailerFrame(fields) {
  const lines = ['0']
  for (let i = 0; i < fields.length; i += 2) {
    checkHeader(fields[i], fields[i + 1])
    lines.push(fields[i] + ': ' + fields[i + 1])
  }
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
}

const responseOwners = new WeakMap()
const closingServers = new WeakSet()

class ServerResponse extends OutgoingMessage {
  #chunks = []
  #information = []
  #size = 0
  #flushed = false
  #noBody = false
  #expected
  #directHeaders
  #persistent = false
  #timing

  constructor(request, options) {
    super(options)
    this.req = request
    const complete = beginTiming('http', 'HttpRequest')
    if (complete && request) {
      const req = { method: request.method, url: request.url, headers: request.headers }
      this.#timing = () => complete({
        req, res: {
          statusCode: this.statusCode, statusMessage: this.statusMessage ?? STATUS_CODES[this.statusCode] ?? 'unknown',
          headers: this.getHeaders(),
        },
      })
    }
    this.sendDate = true
    this.maxRequestsOnConnectionReached = false
    if (request?.httpVersionMajor < 1 || request?.httpVersionMinor < 1) {
      this.useChunkedEncodingByDefault = /\bchunked\b/i.test(request.headers?.te)
      this.shouldKeepAlive = false
    }
  }

  assignSocket(socket) {
    if (socket._httpMessage) {
      throw Object.assign(new Error('ServerResponse has an already assigned socket'), { code: 'ERR_HTTP_SOCKET_ASSIGNED' })
    }
    socket._httpMessage = this
    this.socket = socket
    for (const [packet, callback] of this.#information) socket.write(packet, callback)
    this.#information.length = 0
    pendingInformation.delete(this)
    this.emit('socket', socket)
  }
  detachSocket(socket) {
    if (this.socket === socket) {
      socket._httpMessage = null
      this.socket = null
    }
  }
  writeInformation(status, headers, callback) {
    if (this.headersSent) sent('write')
    if (typeof status !== 'number') invalidArgumentType('statusCode', 'of type number', status)
    if (!Number.isInteger(status) || status < 100 || status > 199) {
      const expected = Number.isInteger(status) ? '>= 100 && <= 199' : 'an integer'
      throw Object.assign(new RangeError('The value of "statusCode" is out of range. It must be ' +
        expected + '. Received ' + status), { code: 'ERR_OUT_OF_RANGE' })
    }
    if (status === 101) {
      throw Object.assign(new RangeError('Invalid status code: 101'), { code: 'ERR_HTTP_INVALID_STATUS_CODE' })
    }
    const lines = ['HTTP/1.1 ' + status + ' ' + (STATUS_CODES[status] ?? 'unknown')]
    function add(name, value) {
      checkHeader(name, value)
      lines.push(name + ': ' + value)
    }
    if (Array.isArray(headers)) {
      if (Array.isArray(headers[0])) {
        for (const pair of headers) add(pair[0], pair[1])
      } else {
        if (headers.length % 2) {
          throw Object.assign(new TypeError("The argument 'headers' is invalid. Received " + formatWithOptions({}, headers)),
            { code: 'ERR_INVALID_ARG_VALUE' })
        }
        for (let i = 0; i < headers.length; i += 2) add(headers[i], headers[i + 1])
      }
    } else if (headers != null) {
      if (typeof headers !== 'object') invalidArgumentType('headers', 'of type object', headers)
      for (const name of Object.keys(headers)) add(name, headers[name])
    }
    const packet = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
    if (this.socket) return this.socket.write(packet, callback)
    // 尚未交付套接字时按调用顺序保存完整临时报文，回调随真正的写操作完成。
    this.#information.push([packet, callback])
    pendingInformation.set(this, (pendingInformation.get(this) ?? 0) + packet.length)
    return this.writableLength < this.writableHighWaterMark
  }
  writeContinue(callback) {
    this.writeInformation(100, {}, callback)
  }
  writeProcessing(callback) {
    this.writeInformation(102, {}, callback)
  }
  writeEarlyHints(headers, callback) {
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
      invalidArgumentType('hints', 'of type object', headers)
    }
    if (headers.link == null) return
    const links = Array.isArray(headers.link) ? headers.link : [headers.link]
    if (!links.length) return
    for (const link of links) {
      if (typeof link !== 'string' || !/^<[^>\r\n]*>(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/.test(link)) {
        throw Object.assign(new TypeError("The argument 'hints' must be an array or string of format " +
          '"</styles.css>; rel=preload; as=style". Received ' + formatWithOptions({}, link)), { code: 'ERR_INVALID_ARG_VALUE' })
      }
    }
    const fields = { __proto__: null, Link: links.join(', ') }
    for (const key of Object.keys(headers)) if (key !== 'link') fields[key] = headers[key]
    this.writeInformation(103, fields, callback)
  }

  writeHead(status, message, headers) {
    if (this.headersSent) sent('write')
    if (!Number.isInteger(status) || status < 100 || status > 999) throw new RangeError('Invalid HTTP status')
    this.statusCode = status
    if (typeof message === 'string') this.statusMessage = message
    else headers = message ?? headers
    if (Array.isArray(headers)) {
      const direct = !this._fields.size
      const pairs = direct && Array.isArray(headers[0])
      if (!pairs && headers.length % 2) {
        throw Object.assign(new TypeError("The argument 'headers' is invalid"), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      // writeHead 可直接接收 rawHeaders。已暂存的同名字段只替换一次，后续值保持独立。
      const seen = new Set()
      for (let i = 0; i < headers.length; i += pairs ? 1 : 2) {
        const [name, value] = pairs ? headers[i] : [headers[i], headers[i + 1]]
        if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
        const key = name.toLowerCase()
        if (direct) {
          checkHeader(name, value)
          this.#directHeaders ??= []
          this.#directHeaders.push([name, value])
        } else if (seen.has(key)) this.appendHeader(name, value)
        else {
          this.setHeader(name, value)
          seen.add(key)
        }
      }
    } else {
      for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, value)
    }
    const length = this.#directHeaders?.find(([name]) => name.toLowerCase() === 'content-length')
    const transfer = this.#directHeaders?.find(([name]) => name.toLowerCase() === 'transfer-encoding')
    this._markHeadersSent(length?.[1], transfer?.[1])
    return this
  }

  _write(chunk, encoding, done) {
    // 单次 end(data) 可以计算长度。先调用 write 或 writeHead 时应立即把首块交给套接字。
    if (this.socket && !this.#flushed && (!this.finished || this.headersSent)) this._implicitHeader()
    if (!this.headersSent) this.writeHead(this.statusCode)
    this.#size += chunk.length
    if (this.#flushed) {
      if (this.#size > this.#expected) return done(new Error('Response exceeds Content-Length'))
      if (!chunk.length || this.#noBody) return done()
      this.socket.write(this.chunkedEncoding ? chunkFrame(chunk) : chunk, done)
      return
    }
    this.#chunks.push(Buffer.from(chunk))
    done()
  }

  _implicitHeader() {
    if (this.#flushed) return
    if (!this.socket) {
      if (!this.headersSent) this.writeHead(this.statusCode)
      return
    }
    this.#writeHeaders(true)
    if (!this.#noBody) {
      for (const part of this.#chunks) {
        if (part.length) this.socket.write(this.chunkedEncoding ? chunkFrame(part) : part)
      }
    }
    this.#chunks = []
  }

  #writeHeaders(early) {
    if (!this.headersSent) this.writeHead(this.statusCode)
    const status = this.statusCode
    const message = this.statusMessage ?? STATUS_CODES[status] ?? 'unknown'
    checkHeader('status', message)
    const head = this.req.method === 'HEAD'
    const empty = status < 200 || status === 204 || status === 304
    this.#noBody = head || empty
    // 提前发头时只有长度已知或分块两种形式。始终避免同时传输两种长度声明。
    const fields = new Map(this._fields)
    const lines = ['HTTP/1.1 ' + status + ' ' + message]
    let date = fields.has('date')
    for (const [name, value] of this.#directHeaders ?? []) {
      const key = name.toLowerCase()
      if (key === 'connection') {
        fields.set(key, value)
        continue
      }
      if (key === 'transfer-encoding') continue
      if (key === 'content-length') fields.set(key, value)
      else {
        if (key === 'date') date = true
        lines.push(name + ': ' + value)
      }
    }
    fields.delete('transfer-encoding')
    // 只写报头的响应保留应用明确给出的长度，不用已丢弃的正文推断长度。
    if ((early || this.chunkedEncoding) && !this.#noBody) {
      if (fields.has('content-length')) {
        const header = String(fields.get('content-length'))
        if (!/^\d+$/.test(header) || this.#size > Number(header)) {
          throw new RangeError('Invalid response length')
        }
        this.#expected = Number(header)
        this.chunkedEncoding = false
      } else if (this.chunkedEncoding || this.useChunkedEncodingByDefault) {
        this.chunkedEncoding = true
        fields.set('transfer-encoding', 'chunked')
      } else this.shouldKeepAlive = false
    } else if (!this.#noBody) fields.set('content-length', this.#size)
    const server = responseOwners.get(this)
    if (/\bclose\b/i.test(fields.get('connection')) || this.socket.readableEnded || closingServers.has(server)) {
      this.shouldKeepAlive = false
    }
    this.#persistent = !!server && this.shouldKeepAlive
    if (this.#persistent && !this.maxRequestsOnConnectionReached) {
      fields.set('connection', 'keep-alive')
      if (server.keepAliveTimeout > 0 && !fields.has('keep-alive')) {
        const maximum = server.maxRequestsPerSocket
        fields.set('keep-alive', 'timeout=' + Math.floor(server.keepAliveTimeout / 1000) +
          (maximum > 0 ? ', max=' + maximum : ''))
      }
    } else fields.set('connection', 'close')
    if (this.sendDate && !date) fields.set('date', new Date().toUTCString())
    for (const [name, value] of fields) {
      for (const part of Array.isArray(value) ? value : [value]) {
        checkHeader(name, String(part))
        lines.push(name + ': ' + part)
      }
    }
    const header = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
    this.socket.write(header)
    this.#flushed = true
  }

  _final(done) {
    if (!this.socket) {
      if (!this.headersSent) this.writeHead(this.statusCode)
      this.once('socket', () => {
        if (!this.destroyed) this._final(done)
      })
      return
    }
    try {
      if (this.chunkedEncoding || this._trailers.length) this._implicitHeader()
      const buffered = !this.#flushed
      if (buffered) this.#writeHeaders(false)
      if (this.#expected !== undefined && this.#expected !== this.#size) {
        throw Object.assign(new Error('Response length mismatch'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
      }
      if (this._trailers.length && !this.chunkedEncoding) {
        throw Object.assign(new Error('Trailers require chunked encoding'), { code: 'ERR_HTTP_TRAILER_INVALID' })
      }
      const body = this.chunkedEncoding ? trailerFrame(this._trailers)
        : buffered && !this.#noBody ? Buffer.concat(this.#chunks) : undefined
      const socket = this.socket
      const complete = error => {
        if (!error) this.#timing?.()
        this.#timing = undefined
        done(error)
      }
      if (this.#persistent) {
        socket.write(body ?? Buffer.alloc(0), complete)
        return
      }
      socket.end(body, error => {
        complete(error)
        socket.destroy()
      })
    } catch (error) {
      done(error)
    }
  }
}

ServerResponse.prototype.statusCode = 200
ServerResponse.prototype.statusMessage = undefined
ServerResponse.prototype.writeHeader = ServerResponse.prototype.writeHead
constructorNames({ IncomingMessage, OutgoingMessage, ServerResponse })
registerReadable(IncomingMessage)
enumerableMethods(IncomingMessage, ['setTimeout'])
for (const key of ['connection', 'headers', 'headersDistinct', 'trailers', 'trailersDistinct']) {
  Object.defineProperty(IncomingMessage.prototype, key, { configurable: false })
}
for (const key of ['connection', 'socket', 'errored', 'closed', 'writableFinished', 'writableObjectMode',
  'writableLength', 'writableHighWaterMark', 'writableCorked', 'writableEnded', 'writableNeedDrain']) {
  Object.defineProperty(OutgoingMessage.prototype, key, { configurable: false })
}
enumerableMethods(OutgoingMessage, ['headersSent', '_implicitHeader', 'cork', 'uncork', 'setTimeout', 'destroy', 'setHeader',
  'setHeaders', 'appendHeader', 'getHeader', 'getHeaderNames', 'getRawHeaderNames', 'getHeaders',
  'hasHeader', 'removeHeader', 'write', 'addTrailers', 'end', 'flushHeaders', 'pipe', Symbol.for('nodejs.rejection')])
enumerableMethods(ServerResponse, ['assignSocket', 'detachSocket', 'writeInformation', 'writeContinue',
  'writeProcessing', 'writeEarlyHints', 'writeHead'])
// 已建立但尚未收到首条请求的连接仍处于等待报头阶段。只有响应完成、等待复用的连接才是空闲连接。
const idleConnections = new WeakSet()
const upgraded = new WeakSet()

function handleConnection(server, socket) {
  const parser = idle.pop() ?? new HTTPParser(HTTPParser.REQUEST)
  const maximum = server.maxHeadersCount
  const pending = []
  const outstanding = new Set()
  let requests = 0
  let timeout
  let headerTimeout
  let current
  let idleTimeout = false
  let handoff
  let rest
  let request
  let upgrade
  let lastRequest = false
  let received
  let previousBytes
  let done = false
  function begin() {
    done = false
    received = 0
    request = undefined
    parser.headerSize = 0
    parser.maxHeaderSize = server.maxHeaderSize || maxHeaders
    if (idleTimeout) {
      idleTimeout = false
      socket.setTimeout?.(server.timeout)
    }
    if (server.requestTimeout) timeout = setTimeout(() => socket.destroy(), server.requestTimeout)
    if (server.headersTimeout) headerTimeout = setTimeout(() => socket.destroy(), server.headersTimeout)
  }
  function waitForNext() {
    if (!done || current || upgrade || socket.destroyed || socket.writableEnded) return
    idleConnections.add(socket)
    if (closingServers.has(server) || socket.readableEnded) {
      socket.end()
      return
    }
    if (server.keepAliveTimeout > 0 && socket.setTimeout) {
      idleTimeout = true
      socket.setTimeout(server.keepAliveTimeout + server.keepAliveTimeoutBuffer)
    }
  }
  function onTimeout() {
    if (!server.emit('timeout', socket)) socket.destroy()
  }
  begin()
  if (server.timeout) socket.setTimeout?.(server.timeout)
  socket.on('timeout', onTimeout)
  socket.once('close', () => {
    clearTimeout(timeout)
    clearTimeout(headerTimeout)
    socket.off('timeout', onTimeout)
    // 同一连接上的较早请求也可能仍在等待响应或消费正文，不能只取消最后解析的一条。
    if (request && !request.complete) outstanding.add(request)
    for (const incoming of outstanding) {
      if (!incoming.destroyed) incoming.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
    }
    outstanding.clear()
    const response = socket._httpMessage
    if (response && !response.finished) response.destroy()
    for (const queued of pending) queued.destroy()
    pending.length = 0
    done = true
    if (idle.length >= maxIdle || parser.hadError) return
    // 不在池中保留上个请求的对象、缓冲区或回调。
    delete parser.consumeLine
    delete parser.reinitialize
    delete parser[HTTPParser.kOnHeaders]
    delete parser[HTTPParser.kOnHeadersComplete]
    delete parser[HTTPParser.kOnBody]
    delete parser[HTTPParser.kOnMessageComplete]
    parser.chunk = null
    parser.initialize(HTTPParser.REQUEST)
    idle.push(parser)
  })
  const onError = error => server.emit('clientError', error, socket)
  const onEnd = () => {
    // 请求体读完后客户端仍可能中止流式响应。默认结束写端，显式允许半关闭时留给应用继续写。
    if (!done) {
      if (!received) return socket.destroy()
      const error = Object.assign(new Error('Parse Error'), {
        code: 'HPE_INVALID_EOF_STATE', reason: 'Invalid EOF state', bytesParsed: 0,
      })
      if (server.emit('clientError', error, socket)) return
      if (socket.writable && !current?.headersSent) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => socket.destroy())
      } else socket.destroy()
    } else if ((!current || !server.httpAllowHalfOpen) && !socket.writableEnded) socket.end()
  }
  socket.on('error', onError)
  socket.once('end', onEnd)
  // http-parser-js 在本条消息完成时先重置，再把本次 execute 的总长度计入下一条报头。
  // 抵消已消费的正文与待重投的后续帧。每条请求的报头仍由 begin 和完整报头回调独立校验。
  parser.reinitialize = function (type) {
    this.initialize(type)
    this.headerSize = -this.offset
  }
  const readLine = parser.consumeLine
  parser.consumeLine = function () {
    const line = readLine.call(this)
    if (line !== undefined && this.state === 'BODY_CHUNKHEAD') {
      if (!/^[0-9a-f]+(?:;.*)?$/i.test(line)) throw new Error('Invalid chunk size')
    }
    return line
  }
  parser[HTTPParser.kOnHeadersComplete] = info => {
    if (done || info.versionMajor !== 1 || info.versionMinor > 1) throw new Error('Invalid HTTP request')
    clearTimeout(headerTimeout)
    if (previousBytes + parser.offset > parser.maxHeaderSize) {
      throw Object.assign(new Error('Request headers too large'), { code: 'HPE_HEADER_OVERFLOW' })
    }
    checkHeaderCount(info.headers, maximum)
    request = new IncomingMessage(socket, info, server.joinDuplicateHeaders)
    const tunnel = request.method === 'CONNECT'
    request.upgrade = tunnel || info.upgrade && (
      server.shouldUpgradeCallback ? server.shouldUpgradeCallback(request) : server.listenerCount('upgrade') > 0
    )
    if (request.upgrade) {
      upgrade = tunnel ? 'connect' : 'upgrade'
      return 2
    }
    const response = new ServerResponse(request)
    const incoming = request
    outstanding.add(incoming)
    responseOwners.set(response, server)
    response.shouldKeepAlive = !!info.shouldKeepAlive
    lastRequest = !info.shouldKeepAlive
    // 先让业务处理后续完整请求，写端严格串行交付，同一连接不能交错不同响应的字节。
    if (current) pending.push(response)
    else {
      current = response
      response.assignSocket(socket)
    }
    response.once('finish', () => {
      outstanding.delete(incoming)
      if (current !== response || socket.destroyed) return
      response.detachSocket(socket)
      if (!incoming.readableEnded && !incoming.readableDidRead) incoming.resume()
      current = pending.shift()
      if (socket.writableEnded) return
      if (current) current.assignSocket(socket)
      else if (handoff) handoff()
      else waitForNext()
    })
    response.on('error', () => socket.destroy())
    const limit = server.maxRequestsPerSocket
    if (request.httpVersion === '1.1' && typeof limit === 'number' && limit > 0) {
      requests++
      response.maxRequestsOnConnectionReached = requests >= limit
      if (requests > limit) {
        server.emit('dropRequest', request, socket)
        response.writeHead(503)
        response.end()
        return
      }
    }
    if (request.headers.expect?.toLowerCase() === '100-continue') {
      if (server.emit('checkContinue', request, response)) return
      response.writeContinue()
    }
    server.emit('request', request, response)
  }
  parser[HTTPParser.kOnHeaders] = headers => {
    checkHeaderCount(headers, maximum)
    request.rawTrailers = [...headers]
    addHttpFields(request.rawTrailers, request.trailers, server.joinDuplicateHeaders)
  }
  parser[HTTPParser.kOnBody] = (chunk, offset, length) => {
    request.push(chunk.subarray(offset, offset + length))
  }
  parser[HTTPParser.kOnMessageComplete] = () => {
    done = true
    clearTimeout(timeout)
    request.complete = true
    request.push(null)
    if (upgrade) return
    // 只在完整报文结束后交回剩余字节；下一段重新计算报头大小和请求超时。
    if (parser.offset < parser.end) rest = parser.chunk.subarray(parser.offset, parser.end)
    parser.offset = parser.end
    waitForNext()
  }
  function onData(chunk) {
    if (socket.destroyed) return
    const size = chunk.length
    try {
      do {
        // 连接关闭意图在完整请求结束后生效，不等待响应写完。允许尾部空行。
        if (done && lastRequest) {
          const next = chunk.findIndex(byte => byte !== 13 && byte !== 10)
          if (next < 0) return
          const reason = 'Data after `Connection: close`'
          throw Object.assign(new Error('Parse Error: ' + reason), {
            code: 'HPE_CLOSED_CONNECTION', reason, bytesParsed: size - chunk.length + next + 1,
          })
        }
        if (socket.writableEnded) return
        if (done) begin()
        idleConnections.delete(socket)
        previousBytes = received
        received += chunk.length
        const result = parser.execute(chunk)
        if (result instanceof Error) throw result
        if (upgrade) {
          // 获得首帧后立即停止 HTTP 解析。若前一条响应尚未写完，等写端释放再移交套接字。
          const head = chunk.subarray(result)
          socket.off('data', onData)
          socket.pause()
          handoff = () => {
            socket.off('error', onError)
            socket.off('end', onEnd)
            socket.off('timeout', onTimeout)
            socket.readableFlowing = null
            upgraded.add(socket)
            if (!server.emit(upgrade, request, socket, head)) socket.destroy()
          }
          if (!current) handoff()
          return
        }
        chunk = rest
        rest = undefined
      } while (chunk && !socket.destroyed)
    } catch (error) {
      done = true
      socket.off('data', onData)
      if (request && !request.complete) request.destroy()
      if (error.message === 'max header size exceeded') error.code = 'HPE_HEADER_OVERFLOW'
      // 已经提交最后一条响应时，宿主写入仍可能在途。先交付正文，再允许错误处理器关闭连接。
      if (error.code === 'HPE_CLOSED_CONNECTION' && socket.writableEnded && !socket.writableFinished) {
        socket.once('finish', () => server.emit('clientError', error, socket))
        return
      }
      if (server.emit('clientError', error, socket)) return
      if (!socket.writable || current?.headersSent) return socket.destroy()
      const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400
      socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        () => socket.destroy())
    }
  }
  socket.on('data', onData)
}

export function httpServer(base, secure) {
  const api = serverApi(class Server extends base.Server {
    constructor(options, listener) {
      const [settings, handler] = serverOptions(options, listener)
      const transport = { ...settings, allowHalfOpen: true }
      if (!secure) delete transport.blockList
      super(transport)
      this.httpAllowHalfOpen = false
      this.joinDuplicateHeaders = settings.joinDuplicateHeaders
      if (settings.shouldUpgradeCallback !== undefined) {
        if (typeof settings.shouldUpgradeCallback !== 'function') {
          invalidArgumentType('options.shouldUpgradeCallback', 'of type function', settings.shouldUpgradeCallback)
        }
        this.shouldUpgradeCallback = settings.shouldUpgradeCallback
      }
      this.maxHeaderSize = httpInteger('maxHeaderSize', settings.maxHeaderSize)
      this.maxHeadersCount = null
      this.requestTimeout = httpInteger('requestTimeout', settings.requestTimeout) ?? 300000
      this.headersTimeout = httpInteger('headersTimeout', settings.headersTimeout) ?? Math.min(60000, this.requestTimeout)
      if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
        throw Object.assign(new RangeError('headersTimeout exceeds requestTimeout'), { code: 'ERR_OUT_OF_RANGE' })
      }
      this.keepAliveTimeout = httpInteger('keepAliveTimeout', settings.keepAliveTimeout) ?? 5000
      this.keepAliveTimeoutBuffer = httpInteger('keepAliveTimeoutBuffer', settings.keepAliveTimeoutBuffer) ?? 1000
      if (!secure) this.maxRequestsPerSocket = 0
      this.timeout = 0
      this.on('listening', () => closingServers.delete(this))
      if (handler) this.on('request', handler)
      this.on(secure ? 'secureConnection' : 'connection', socket => handleConnection(this, socket))
    }

    close(...args) {
      closingServers.add(this)
      this.closeIdleConnections()
      return super.close(...args)
    }
    async [Symbol.asyncDispose]() {
      await disposeListener(this)
    }
    closeAllConnections() {
      this._destroyConnections(socket => !upgraded.has(socket))
    }
    closeIdleConnections() {
      this._destroyConnections(socket => idleConnections.has(socket))
    }
    setTimeout(delay, callback) {
      this.timeout = delay
      if (callback) this.on('timeout', callback)
      return this
    }
  })
  constructorNames({ createServer: api.createServer })
  enumerableMethods(api.Server, ['close', 'closeAllConnections', 'closeIdleConnections', 'setTimeout', Symbol.asyncDispose])
  if (secure) return api
  // HTTPS 沿用 TLS 的拒绝处理。HTTP 只有在响应尚未提交时才允许改写成 500。
  const rejection = Symbol.for('nodejs.rejection')
  api.Server.prototype[rejection] = function (failure, event, ...args) {
    if (event !== 'request') {
      base.Server.prototype[rejection].call(this, failure, event, ...args)
      return
    }
    const response = args[1]
    if (response.headersSent || response.writableEnded) {
      response.destroy()
      return
    }
    for (const name of response.getHeaderNames()) response.removeHeader(name)
    response.statusCode = 500
    response.end(STATUS_CODES[500])
  }
  return {
    ...api,
    IncomingMessage, ServerResponse, OutgoingMessage, STATUS_CODES, METHODS: methods.slice(),
    isValidHeaderName, isValidHeaderValue, validateHeaderName, validateHeaderValue, maxHeaderSize: maxHeaders,
    setMaxIdleHTTPParsers,
  }
}
