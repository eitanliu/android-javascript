import { HTTPParser } from 'http-parser-js'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { serverApi, serverOptions } from './server'

const STATUS_CODES = NODE_HTTP_STATUS_CODES
const maxBody = 1024 * 1024
const maxHeaders = 16 * 1024
const idle = []
let maxIdle = 1000

function setMaxIdleHTTPParsers(limit) {
  if (typeof limit !== 'number') throw Object.assign(new TypeError('Expected a number'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isSafeInteger(limit) || limit < 1) throw Object.assign(new RangeError('Invalid parser count'), { code: 'ERR_OUT_OF_RANGE' })
  maxIdle = limit
  if (idle.length > limit) idle.length = limit
}

function isValidHeaderName(name) {
  return typeof name === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
}

function isValidHeaderValue(value) {
  return value !== undefined && !/[^\t\x20-\x7e\x80-\xff]/.test(value)
}

function validateHeaderName(name) {
  if (!isValidHeaderName(name)) throw Object.assign(new TypeError('Invalid HTTP header name'), { code: 'ERR_INVALID_HTTP_TOKEN' })
}

function validateHeaderValue(name, value) {
  if (!isValidHeaderValue(value)) {
    const code = value === undefined ? 'ERR_HTTP_INVALID_HEADER_VALUE' : 'ERR_INVALID_CHAR'
    throw Object.assign(new TypeError('Invalid value for header ' + name), { code })
  }
}

function checkHeader(name, value) {
  validateHeaderName(name)
  validateHeaderValue(name, value)
}

export class IncomingMessage extends Readable {
  constructor(socket, info) {
    super({ read() {} })
    this.socket = this.connection = socket
    if (!info) return
    this.method = HTTPParser.methods[info.method]
    this.url = info.url
    this.httpVersionMajor = info.versionMajor
    this.httpVersionMinor = info.versionMinor
    this.httpVersion = info.versionMajor + '.' + info.versionMinor
    this.complete = false
    this.headers = Object.create(null)
    this.rawHeaders = info.headers
    for (let i = 0; i < info.headers.length; i += 2) {
      const name = info.headers[i].toLowerCase()
      const value = info.headers[i + 1]
      checkHeader(name, value)
      if (this.headers[name] === undefined) this.headers[name] = value
      else if (['host', 'content-length', 'transfer-encoding'].includes(name)) throw new Error('Duplicate header')
      else this.headers[name] += (name === 'cookie' ? '; ' : ', ') + value
    }
    if (this.httpVersion === '1.1' && !this.headers.host) throw new Error('Missing Host')
    const length = this.headers['content-length']
    const transfer = this.headers['transfer-encoding']
    if (transfer !== undefined && (length !== undefined || transfer.toLowerCase() !== 'chunked')) {
      throw new Error('Unsupported transfer encoding')
    }
    if (length !== undefined && !/^\d+$/.test(length)) throw new Error('Invalid Content-Length')
    if (Number(length) > maxBody) throw new RangeError('Request too large')
  }
}

export class OutgoingMessage extends Writable {
  _fields = new Map()
  #names = new Map()
  headersSent = false

  setHeader(name, value) {
    if (this.headersSent) throw new Error('Headers already sent')
    validateHeaderName(name)
    for (const part of Array.isArray(value) ? value : [value]) validateHeaderValue(name, part)
    this._fields.set(name.toLowerCase(), value)
    this.#names.set(name.toLowerCase(), name)
    return this
  }

  setHeaders(headers) {
    for (const [key, value] of headers) this.setHeader(key, value)
    return this
  }

  appendHeader(name, value) {
    return this.setHeader(name, this.hasHeader(name) ? [this.getHeader(name), value].flat() : value)
  }

  getHeader(name) {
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
    return this._fields.has(name.toLowerCase())
  }

  removeHeader(name) {
    if (this.headersSent) throw new Error('Headers already sent')
    this._fields.delete(name.toLowerCase())
    this.#names.delete(name.toLowerCase())
  }
}

class ServerResponse extends OutgoingMessage {
  #chunks = []
  #size = 0

  constructor(request) {
    super()
    this.req = request
    this.socket = this.connection = request.socket
    this.statusCode = 200
    this.sendDate = true
  }

  writeHead(status, message, headers) {
    if (this.headersSent) throw new Error('Headers already sent')
    if (!Number.isInteger(status) || status < 100 || status > 999) throw new RangeError('Invalid HTTP status')
    this.statusCode = status
    if (typeof message === 'string') this.statusMessage = message
    else headers = message ?? headers
    for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, value)
    this.headersSent = true
    return this
  }

  _write(chunk, encoding, done) {
    if (this.#size + chunk.length > maxBody) return done(new RangeError('Response too large'))
    if (!this.headersSent) this.writeHead(this.statusCode)
    this.#chunks.push(Buffer.from(chunk))
    this.#size += chunk.length
    done()
  }

  _final(done) {
    if (!this.headersSent) this.writeHead(this.statusCode)
    const status = this.statusCode
    const message = this.statusMessage ?? STATUS_CODES[status] ?? 'unknown'
    checkHeader('status', message)
    const head = this.req.method === 'HEAD'
    const empty = status < 200 || status === 204 || status === 304
    // 每条连接处理一个请求，按实际字节数封装响应，避免用户提供的长度与输出不一致。
    this._fields.set('connection', 'close')
    this._fields.delete('transfer-encoding')
    if (empty) this._fields.delete('content-length')
    else if (!head || !this.hasHeader('content-length')) this._fields.set('content-length', this.#size)
    if (this.sendDate && !this.hasHeader('date')) this._fields.set('date', new Date().toUTCString())
    const lines = ['HTTP/1.1 ' + status + ' ' + message]
    for (const [name, value] of this._fields) {
      for (const part of Array.isArray(value) ? value : [value]) {
        checkHeader(name, String(part))
        lines.push(name + ': ' + part)
      }
    }
    const header = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
    if (header.length > maxHeaders) return done(new RangeError('Response headers too large'))
    this.socket.write(header)
    const body = head || empty ? undefined : Buffer.concat(this.#chunks)
    this.socket.end(body, error => {
      done(error)
      this.socket.destroy()
    })
  }
}

function handleConnection(server, socket) {
  const parser = idle.pop() ?? new HTTPParser(HTTPParser.REQUEST)
  const timeout = setTimeout(() => socket.destroy(), server.requestTimeout)
  socket.once('close', () => {
    clearTimeout(timeout)
    done = true
    if (idle.length >= maxIdle || parser.hadError) return
    // 不在池中保留上个请求的对象、缓冲区或回调。
    delete parser.consumeLine
    delete parser[HTTPParser.kOnHeadersComplete]
    delete parser[HTTPParser.kOnBody]
    delete parser[HTTPParser.kOnMessageComplete]
    parser.chunk = null
    parser.initialize(HTTPParser.REQUEST)
    idle.push(parser)
  })
  socket.on('error', error => server.emit('clientError', error, socket))
  let request
  let bytes = 0
  let received = 0
  let previousBytes = 0
  let done = false
  parser.maxHeaderSize = maxHeaders
  const readLine = parser.consumeLine
  parser.consumeLine = function () {
    const line = readLine.call(this)
    if (line !== undefined && this.state === 'BODY_CHUNKHEAD') {
      if (!/^[0-9a-f]+(?:;.*)?$/i.test(line)) throw new Error('Invalid chunk size')
      if (parseInt(line, 16) > maxBody - bytes) throw new RangeError('Request too large')
    }
    return line
  }
  parser[HTTPParser.kOnHeadersComplete] = info => {
    if (done || info.upgrade || info.versionMajor !== 1 || info.versionMinor > 1) throw new Error('Invalid HTTP request')
    if (previousBytes + parser.offset > maxHeaders) throw new RangeError('Request headers too large')
    request = new IncomingMessage(socket, info)
    if (request.headers.expect?.toLowerCase() === '100-continue') socket.write('HTTP/1.1 100 Continue\r\n\r\n')
    const response = new ServerResponse(request)
    response.on('error', () => socket.destroy())
    server.emit('request', request, response)
  }
  parser[HTTPParser.kOnBody] = (chunk, offset, length) => {
    bytes += length
    if (bytes > maxBody) throw new RangeError('Request too large')
    request.push(chunk.subarray(offset, offset + length))
  }
  parser[HTTPParser.kOnMessageComplete] = () => {
    done = true
    request.complete = true
    request.push(null)
    // 不把同一数据块内剩余的字节解析成第二个请求。
    parser.offset = parser.end
    socket.pause()
  }
  socket.on('data', chunk => {
    if (done) return
    try {
      previousBytes = received
      received += chunk.length
      if (received > maxBody + maxHeaders) throw new RangeError('Request too large')
      const result = parser.execute(chunk)
      if (result instanceof Error) throw result
    } catch (error) {
      done = true
      if (request) request.destroy()
      if (server.emit('clientError', error, socket)) return
      const status = error instanceof RangeError ? 413 : 400
      socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        () => socket.destroy())
    }
  })
  socket.once('end', () => {
    if (!done) socket.destroy()
  })
}

export function httpServer(base, secure) {
  const api = serverApi(class Server extends base.Server {
    constructor(options, listener) {
      const [settings, handler] = serverOptions(options, listener)
      super({ ...settings, allowHalfOpen: true })
      this.requestTimeout = settings.requestTimeout ?? 30000
      if (handler) this.on('request', handler)
      this.on(secure ? 'secureConnection' : 'connection', socket => handleConnection(this, socket))
    }

    closeAllConnections() {
      this._destroyConnections()
    }
  })
  return {
    ...api, IncomingMessage, ServerResponse, OutgoingMessage, STATUS_CODES, METHODS: HTTPParser.methods.slice(),
    isValidHeaderName, isValidHeaderValue, validateHeaderName, validateHeaderValue, maxHeaderSize: maxHeaders,
    setMaxIdleHTTPParsers,
  }
}
