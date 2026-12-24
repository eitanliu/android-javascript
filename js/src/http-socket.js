import { HTTPParser } from 'http-parser-js'
import events from './events'
import {
  IncomingMessage, addHttpFields, chunkFrame, maxHeaders, trailerFrame, validateHeaderName, validateHeaderValue,
} from './http-server'
import { matchesDestination } from './sockets'
import { proxyFor, proxyOption } from './proxy'

// 显式传入的套接字同时受 SocketAccess 和 NetworkAccess 限制。每次只接收一个 HTTP/1.x 响应。
export async function exchangeHttp(request, outgoing, target, body, policy) {
  const socket = outgoing.socket
  const method = outgoing.method
  const url = new URL(target)
  const tls = url.protocol === 'https:'
  if (proxyFor(url, { [proxyOption]: outgoing.agent?.options?.proxyEnv })) {
    throw Object.assign(new Error('An explicit socket cannot replace an HTTP proxy'), { code: 'EACCES' })
  }
  const headers = outgoing.getHeaders()
  await request('authorizeHttp', [url.href, method, headers]).promise
  if (socket.connecting) await events.once(socket, tls ? 'secureConnect' : 'connect')
  if (!matchesDestination(socket, url, policy) || socket.destroyed || socket.remotePort !== Number(url.port || (tls ? 443 : 80)) ||
      !!socket.encrypted !== tls || (tls && !socket.authorized)) {
    throw Object.assign(new Error('Unexpected HTTP socket'), { code: 'EACCES' })
  }
  if (tls && socket.alpnProtocol && socket.alpnProtocol !== 'http/1.1') {
    throw Object.assign(new Error('Explicit HTTP socket requires HTTP/1.1'), { code: 'ERR_INVALID_PROTOCOL' })
  }
  const lines = [method + ' ' + url.pathname + url.search + ' HTTP/1.1']
  if (!outgoing.hasHeader('host')) lines.push('Host: ' + url.host)
  if (!outgoing.hasHeader('connection')) lines.push('Connection: close')
  for (const [key, value] of Object.entries(headers)) {
    validateHeaderName(key)
    for (const field of Array.isArray(value) ? value : [value]) {
      const text = String(field)
      validateHeaderValue(key, text)
      lines.push(key + ': ' + text)
    }
  }
  const trailers = outgoing._trailers
  const chunked = trailers.length || outgoing.hasHeader('transfer-encoding')
  if (outgoing.hasHeader('content-length')) {
    if (chunked || Number(headers['content-length']) !== (body?.length ?? 0)) {
      throw Object.assign(new Error('Invalid Content-Length'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
    }
  } else if (chunked) {
    if (!outgoing.hasHeader('transfer-encoding')) lines.push('Transfer-Encoding: chunked')
  } else if (body) lines.push('Content-Length: ' + body.length)
  const head = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
  const payload = [head]
  if (body?.length) payload.push(chunked ? chunkFrame(body) : body)
  if (chunked) payload.push(trailerFrame(trailers))
  return new Promise((resolve, reject) => {
    const parser = new HTTPParser(HTTPParser.RESPONSE)
    parser.maxHeaderSize = outgoing.maxHeaderSize || maxHeaders
    const response = new IncomingMessage(socket)
    const parts = []
    let ended = false
    function finish(error) {
      if (ended) return
      ended = true
      socket.off('data', receive)
      socket.off('end', eof)
      socket.off('error', finish)
      socket.off('close', closed)
      if (error) reject(error)
      else {
        response.complete = true
        response.push(Buffer.concat(parts))
        response.push(null)
        resolve(response)
      }
    }
    function closed() {
      finish(Object.assign(new Error('Incomplete HTTP response'), { code: 'ECONNRESET' }))
    }
    function eof() {
      try {
        const error = parser.finish()
        if (error instanceof Error) finish(error)
        if (!ended) closed()
      } catch (error) {
        finish(error)
      }
    }
    function receive(bytes) {
      try {
        const size = parser.execute(bytes)
        if (size instanceof Error) finish(size)
      } catch (error) {
        finish(error)
      }
    }
    parser[HTTPParser.kOnHeadersComplete] = info => {
      if (info.upgrade || info.versionMajor !== 1) throw new Error('Unsupported HTTP response')
      if (parser.headerSize + parser.offset > parser.maxHeaderSize) {
        throw Object.assign(new Error('Response headers too large'), { code: 'HPE_HEADER_OVERFLOW' })
      }
      response.statusCode = info.statusCode
      response.statusMessage = info.statusMessage
      response.httpVersion = info.versionMajor + '.' + info.versionMinor
      response.httpVersionMajor = info.versionMajor
      response.httpVersionMinor = info.versionMinor
      if (info.statusCode >= 200) {
        response.rawHeaders = info.headers.slice()
        addHttpFields(response.rawHeaders, response.headers, outgoing.joinDuplicateHeaders)
      }
      return method === 'HEAD' || info.statusCode < 200
    }
    parser[HTTPParser.kOnHeaders] = fields => {
      response.rawTrailers = fields.slice()
      addHttpFields(response.rawTrailers, response.trailers, outgoing.joinDuplicateHeaders)
    }
    parser[HTTPParser.kOnBody] = (chunk, offset, length) => {
      parts.push(chunk.subarray(offset, offset + length))
    }
    parser[HTTPParser.kOnMessageComplete] = () => {
      if (response.statusCode < 200) return
      parser.offset = parser.end
      finish()
    }
    socket.on('data', receive)
    socket.once('end', eof)
    socket.once('close', closed)
    socket.once('error', finish)
    socket.write(Buffer.concat(payload), error => {
      if (error) finish(error)
    })
  })
}
