import { HTTPParser } from 'http-parser-js'
import { formatWithOptions } from 'node-inspect-extracted'
import { Readable, Stream } from '@jspm/core/nodelibs/stream'
import { disposeListener, enumerableMethods, serverApi, serverOptions } from './server'
import { constructorNames } from './properties'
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
    socket?.once('close', () => {
      if (!this.complete) this.#controller.abort()
    })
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

export class OutgoingMessage extends Stream {
  _fields = new Map()
  _trailers = []
  #names = new Map()
  #sent = false
  #socket = null
  #queue
  #release

  constructor(options) {
    super(options)
    this.writable = true
    this.destroyed = false
    this.finished = false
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
  write(data, encoding, callback) {
    checkChunk(data)
    if (!this._write && !this.destroyed && !this.finished) this._implicitHeader()
    return this.#queue.write(data, encoding, callback)
  }
  end(data, encoding, callback) {
    if (data && typeof data !== 'function') checkChunk(data)
    if (!this._final && !this.finished) this._implicitHeader()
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
  _markHeadersSent() {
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

class ServerResponse extends OutgoingMessage {
  #chunks = []
  #information = []
  #size = 0
  #flushed = false
  #chunked = false
  #noBody = false
  #expected
  #directHeaders

  constructor(request, options) {
    super(options)
    this.req = request
    this.sendDate = true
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
    this._markHeadersSent()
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
      this.socket.write(this.#chunked ? chunkFrame(chunk) : chunk, done)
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
        if (part.length) this.socket.write(this.#chunked ? chunkFrame(part) : part)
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
      if (key === 'connection' || key === 'transfer-encoding') continue
      if (key === 'content-length') fields.set(key, value)
      else {
        if (key === 'date') date = true
        lines.push(name + ': ' + value)
      }
    }
    fields.set('connection', 'close')
    fields.delete('transfer-encoding')
    if (empty) fields.delete('content-length')
    else if (early && !head) {
      if (fields.has('content-length')) {
        const header = String(fields.get('content-length'))
        if (!/^\d+$/.test(header) || this.#size > Number(header)) {
          throw new RangeError('Invalid response length')
        }
        this.#expected = Number(header)
      } else {
        this.#chunked = true
        fields.set('transfer-encoding', 'chunked')
      }
    } else if (!head || !fields.has('content-length')) fields.set('content-length', this.#size)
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
      if (this._trailers.length) this._implicitHeader()
      const buffered = !this.#flushed
      if (buffered) this.#writeHeaders(false)
      if (this.#expected !== undefined && this.#expected !== this.#size) {
        throw Object.assign(new Error('Response length mismatch'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
      }
      if (this._trailers.length && !this.#chunked) {
        throw Object.assign(new Error('Trailers require chunked encoding'), { code: 'ERR_HTTP_TRAILER_INVALID' })
      }
      const body = this.#chunked ? trailerFrame(this._trailers)
        : buffered && !this.#noBody ? Buffer.concat(this.#chunks) : undefined
      const socket = this.socket
      socket.end(body, error => {
        done(error)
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
const processing = new WeakSet()
const upgraded = new WeakSet()

function handleConnection(server, socket) {
  const parser = idle.pop() ?? new HTTPParser(HTTPParser.REQUEST)
  const timeout = server.requestTimeout ? setTimeout(() => socket.destroy(), server.requestTimeout) : undefined
  const headerTimeout = server.headersTimeout ? setTimeout(() => socket.destroy(), server.headersTimeout) : undefined
  if (server.timeout) socket.setTimeout(server.timeout, () => {
    if (!server.emit('timeout', socket)) socket.destroy()
  })
  socket.once('close', () => {
    clearTimeout(timeout)
    clearTimeout(headerTimeout)
    const response = socket._httpMessage
    if (response && !response.finished) response.destroy()
    done = true
    if (idle.length >= maxIdle || parser.hadError) return
    // 不在池中保留上个请求的对象、缓冲区或回调。
    delete parser.consumeLine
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
      request?.destroy()
      socket.destroy()
    } else if (!server.httpAllowHalfOpen && !socket.writableEnded) socket.end()
  }
  socket.on('error', onError)
  socket.once('end', onEnd)
  let request
  let upgrade
  let received = 0
  let previousBytes = 0
  let done = false
  parser.maxHeaderSize = server.maxHeaderSize || maxHeaders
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
    request = new IncomingMessage(socket, info, server.joinDuplicateHeaders)
    processing.add(socket)
    const tunnel = request.method === 'CONNECT'
    request.upgrade = tunnel || info.upgrade && (
      server.shouldUpgradeCallback ? server.shouldUpgradeCallback(request) : server.listenerCount('upgrade') > 0
    )
    if (request.upgrade) {
      upgrade = tunnel ? 'connect' : 'upgrade'
      return 2
    }
    const response = new ServerResponse(request)
    response.assignSocket(socket)
    response.on('error', () => socket.destroy())
    if (request.headers.expect?.toLowerCase() === '100-continue') {
      if (server.emit('checkContinue', request, response)) return
      response.writeContinue()
    }
    server.emit('request', request, response)
  }
  parser[HTTPParser.kOnHeaders] = headers => {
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
    // 不把同一数据块内剩余的字节解析成第二个请求。
    parser.offset = parser.end
  }
  function onData(chunk) {
    if (done) return
    try {
      previousBytes = received
      received += chunk.length
      const result = parser.execute(chunk)
      if (result instanceof Error) throw result
      if (upgrade) {
        // 剩余字节可能已包含第一帧。交由协议使用者读取，不能再送入 HTTP 解析器。
        socket.off('data', onData)
        socket.off('error', onError)
        socket.off('end', onEnd)
        socket.readableFlowing = null
        upgraded.add(socket)
        if (!server.emit(upgrade, request, socket, chunk.subarray(result))) socket.destroy()
      }
    } catch (error) {
      done = true
      if (request) request.destroy()
      if (error.message === 'max header size exceeded') error.code = 'HPE_HEADER_OVERFLOW'
      if (server.emit('clientError', error, socket)) return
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
      super({ ...settings, allowHalfOpen: true })
      this.httpAllowHalfOpen = false
      this.joinDuplicateHeaders = settings.joinDuplicateHeaders
      if (settings.shouldUpgradeCallback !== undefined) {
        if (typeof settings.shouldUpgradeCallback !== 'function') {
          invalidArgumentType('options.shouldUpgradeCallback', 'of type function', settings.shouldUpgradeCallback)
        }
        this.shouldUpgradeCallback = settings.shouldUpgradeCallback
      }
      this.maxHeaderSize = httpInteger('maxHeaderSize', settings.maxHeaderSize)
      this.requestTimeout = httpInteger('requestTimeout', settings.requestTimeout) ?? 300000
      this.headersTimeout = httpInteger('headersTimeout', settings.headersTimeout) ?? Math.min(60000, this.requestTimeout)
      if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
        throw Object.assign(new RangeError('headersTimeout exceeds requestTimeout'), { code: 'ERR_OUT_OF_RANGE' })
      }
      this.keepAliveTimeout = httpInteger('keepAliveTimeout', settings.keepAliveTimeout) ?? 5000
      this.timeout = 0
      if (handler) this.on('request', handler)
      this.on(secure ? 'secureConnection' : 'connection', socket => handleConnection(this, socket))
    }

    close(...args) {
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
      this._destroyConnections(socket => !processing.has(socket))
    }
    setTimeout(delay, callback) {
      this.timeout = delay
      if (callback) this.on('timeout', callback)
      return this
    }
  })
  enumerableMethods(api.Server, ['close', 'closeAllConnections', 'closeIdleConnections', 'setTimeout', Symbol.asyncDispose])
  // HTTPS 沿用 TLS 的拒绝处理。HTTP 只有在响应尚未提交时才允许改写成 500。
  if (!secure) {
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
  }
  return {
    ...api, createServer: (options, listener) => new api.Server(options, listener),
    IncomingMessage, ServerResponse, OutgoingMessage, STATUS_CODES, METHODS: methods.slice(),
    isValidHeaderName, isValidHeaderValue, validateHeaderName, validateHeaderValue, maxHeaderSize: maxHeaders,
    setMaxIdleHTTPParsers,
  }
}
