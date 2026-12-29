import { HTTPParser } from 'http-parser-js'
import events from './events'
import {
  IncomingMessage, addHttpFields, checkHeaderCount, chunkFrame, maxHeaders, trailerFrame, validateHeaderName, validateHeaderValue,
} from './http-server'
import { matchesDestination } from './sockets'
import { proxyFor, proxyOption } from './proxy'

// 显式传入的套接字同时受 SocketAccess 和 NetworkAccess 限制。每次只接收一个 HTTP/1.x 响应。
export async function exchangeHttp(request, outgoing, target, body, policy, activity, signal) {
  const socket = outgoing.socket
  const method = outgoing.method
  const url = new URL(target)
  const tls = url.protocol === 'https:'
  const connect = method === 'CONNECT'
  const port = url.port || (tls ? '443' : '80')
  const authority = url.hostname + ':' + port
  // 仅向原有授权端点发送 CONNECT，不允许请求行指定另一目标或启用代理。
  if (connect && outgoing.path !== authority) {
    throw Object.assign(new Error('Unexpected CONNECT target'), { code: 'EACCES' })
  }
  if (proxyFor(url, { [proxyOption]: outgoing.agent?.options?.proxyEnv })) {
    throw Object.assign(new Error('An explicit socket cannot replace an HTTP proxy'), { code: 'EACCES' })
  }
  const headers = outgoing.getHeaders()
  if (outgoing.sendDate && !outgoing.hasHeader('date')) headers.date = new Date().toUTCString()
  await request('authorizeHttp', [url.href, method, headers]).promise
  // 请求在连接建立前取消时不会再有 connect 事件。中止等待并一起移除错误监听器。
  if (socket.connecting) await events.once(socket, tls ? 'secureConnect' : 'connect', { signal })
  if (!matchesDestination(socket, url, policy) || socket.destroyed || socket.remotePort !== Number(port) ||
      !!socket.encrypted !== tls || (tls && !socket.authorized)) {
    throw Object.assign(new Error('Unexpected HTTP socket'), { code: 'EACCES' })
  }
  if (tls && socket.alpnProtocol && socket.alpnProtocol !== 'http/1.1') {
    throw Object.assign(new Error('Explicit HTTP socket requires HTTP/1.1'), { code: 'ERR_INVALID_PROTOCOL' })
  }
  const lines = [method + ' ' + (connect ? authority : url.pathname + url.search) + ' HTTP/1.1']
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
  const streaming = body instanceof ReadableStream
  const chunked = trailers.length || outgoing.hasHeader('transfer-encoding') || (streaming && !outgoing.hasHeader('content-length'))
  outgoing.chunkedEncoding = !!chunked
  if (outgoing.hasHeader('content-length')) {
    if (chunked || !/^\d+$/.test(headers['content-length']) || (!streaming && Number(headers['content-length']) !== (body?.length ?? 0))) {
      throw Object.assign(new Error('Invalid Content-Length'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
    }
  } else if (chunked) {
    if (!outgoing.hasHeader('transfer-encoding')) lines.push('Transfer-Encoding: chunked')
  } else if (body) lines.push('Content-Length: ' + body.length)
  const head = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1')
  const write = bytes => new Promise((resolve, reject) => {
    socket.write(bytes, error => error ? reject(error) : resolve())
  })
  async function transmit() {
    if (!streaming) {
      const payload = [head]
      if (body?.length) payload.push(chunked ? chunkFrame(body) : body)
      if (chunked) payload.push(trailerFrame(trailers))
      return write(Buffer.concat(payload))
    }
    await write(head)
    let sent = 0
    const expected = Number(headers['content-length'])
    const mismatch = () => Object.assign(new Error('Invalid Content-Length'), { code: 'ERR_HTTP_CONTENT_LENGTH_MISMATCH' })
    for await (const part of body) {
      if (!part.length) continue
      sent += part.byteLength
      if (!chunked && sent > expected) throw mismatch()
      await write(chunked ? chunkFrame(part) : part)
    }
    if (chunked) await write(trailerFrame(outgoing._trailers))
    else if (sent !== expected) throw mismatch()
  }
  return new Promise((resolve, reject) => {
    const parser = new HTTPParser(HTTPParser.RESPONSE)
    parser.maxHeaderSize = outgoing.maxHeaderSize || maxHeaders
    let response
    let ended = false
    let delivered = false
    function detach() {
      ended = true
      socket.off('data', receive)
      socket.off('end', eof)
      socket.off('error', finish)
      socket.off('close', closed)
    }
    function finish(error) {
      if (ended) return
      detach()
      if (error) {
        if (!delivered) reject(error)
        else if (!outgoing.destroyed) {
          // 主动取消时请求会在套接字关闭后通知响应。这里只负责仍在读取的协议错误。
          response.destroy(Object.assign(new Error('aborted', { cause: error }), { code: 'ECONNRESET' }))
        }
      } else {
        response.complete = true
        response.push(null)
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
        activity()
        const size = parser.execute(bytes)
        if (size instanceof Error) finish(size)
        else if (response?.upgrade && !ended) {
          // 返回值是本次传入块中已经消费的字节数。剩余字节属于新协议，不能再交给 HTTP 解析器。
          detach()
          socket.readableFlowing = null
          response.complete = true
          resolve({ response, head: bytes.subarray(size), event: connect ? 'connect' : 'upgrade' })
        }
      } catch (error) {
        finish(error)
      }
    }
    parser[HTTPParser.kOnHeadersComplete] = info => {
      checkHeaderCount(info.headers, outgoing.maxHeadersCount)
      if (info.versionMajor !== 1) throw new Error('Unsupported HTTP response')
      if (parser.headerSize + parser.offset > parser.maxHeaderSize) {
        throw Object.assign(new Error('Response headers too large'), { code: 'HPE_HEADER_OVERFLOW' })
      }
      const httpVersion = info.versionMajor + '.' + info.versionMinor
      if (connect || info.statusCode >= 200 || info.statusCode === 101) {
        // 升级后的流由调用者管理，不再为 IncomingMessage 注册套接字关闭回调。
        response = new IncomingMessage(connect || info.upgrade ? null : socket)
        response.socket = socket
        response.statusCode = info.statusCode
        response.statusMessage = info.statusMessage
        response.httpVersion = httpVersion
        response.httpVersionMajor = info.versionMajor
        response.httpVersionMinor = info.versionMinor
        response.rawHeaders = info.headers.slice()
        addHttpFields(response.rawHeaders, response.headers, outgoing.joinDuplicateHeaders)
        if (connect || info.upgrade) {
          response.upgrade = true
          return 2
        }
        response._read = () => socket.resume()
        delivered = true
        resolve({ response })
      } else {
        const headers = Object.create(null)
        addHttpFields(info.headers, headers, outgoing.joinDuplicateHeaders)
        if (info.statusCode === 100) outgoing.emit('continue')
        outgoing.emit('information', {
          statusCode: info.statusCode, statusMessage: info.statusMessage,
          httpVersion, httpVersionMajor: info.versionMajor, httpVersionMinor: info.versionMinor,
          headers, rawHeaders: info.headers.slice(),
        })
      }
      return method === 'HEAD' || info.statusCode < 200
    }
    parser[HTTPParser.kOnHeaders] = fields => {
      checkHeaderCount(fields, outgoing.maxHeadersCount)
      response.rawTrailers = fields.slice()
      addHttpFields(response.rawTrailers, response.trailers, outgoing.joinDuplicateHeaders)
    }
    parser[HTTPParser.kOnBody] = (chunk, offset, length) => {
      if (!response.push(chunk.subarray(offset, offset + length))) socket.pause()
    }
    parser[HTTPParser.kOnMessageComplete] = () => {
      if (!response || response.upgrade) return
      parser.offset = parser.end
      finish()
    }
    socket.on('data', receive)
    socket.once('end', eof)
    socket.once('close', closed)
    socket.once('error', finish)
    transmit().catch(finish)
  })
}
