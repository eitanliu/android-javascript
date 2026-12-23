import { HTTPParser } from 'http-parser-js'
import { Readable, Writable } from '@jspm/core/nodelibs/stream'
import { serverApi, serverOptions } from './server'

const STATUS_CODES = NODE_HTTP_STATUS_CODES
const maxBody = 1024 * 1024
const maxHeaders = 16 * 1024

function checkHeader(name, value) {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
    throw new TypeError('Invalid HTTP header')
  }
}

class IncomingMessage extends Readable {
  constructor(socket, info) {
    super({ read() {} })
    this.socket = this.connection = socket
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

class ServerResponse extends Writable {
  #headers = new Map()
  #chunks = []
  #size = 0

  constructor(request) {
    super()
    this.req = request
    this.socket = this.connection = request.socket
    this.statusCode = 200
    this.headersSent = false
    this.sendDate = true
  }

  setHeader(name, value) {
    if (this.headersSent) throw new Error('Headers already sent')
    for (const part of Array.isArray(value) ? value : [value]) checkHeader(name, String(part))
    this.#headers.set(name.toLowerCase(), value)
    return this
  }

  getHeader(name) {
    return this.#headers.get(name.toLowerCase())
  }

  getHeaders() {
    return Object.assign(Object.create(null), Object.fromEntries(this.#headers))
  }

  getHeaderNames() {
    return [...this.#headers.keys()]
  }

  hasHeader(name) {
    return this.#headers.has(name.toLowerCase())
  }

  removeHeader(name) {
    if (this.headersSent) throw new Error('Headers already sent')
    this.#headers.delete(name.toLowerCase())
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
    this.#headers.set('connection', 'close')
    this.#headers.delete('transfer-encoding')
    if (empty) this.#headers.delete('content-length')
    else if (!head || !this.hasHeader('content-length')) this.#headers.set('content-length', this.#size)
    if (this.sendDate && !this.hasHeader('date')) this.#headers.set('date', new Date().toUTCString())
    const lines = ['HTTP/1.1 ' + status + ' ' + message]
    for (const [name, value] of this.#headers) {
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
  const parser = new HTTPParser(HTTPParser.REQUEST)
  const timeout = setTimeout(() => socket.destroy(), server.requestTimeout)
  socket.once('close', () => clearTimeout(timeout))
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
  return { ...api, IncomingMessage, ServerResponse, STATUS_CODES, METHODS: HTTPParser.methods.slice() }
}
