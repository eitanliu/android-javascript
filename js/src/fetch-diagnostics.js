import { diagnostics } from './channels'

const events = ['create', 'bodyChunkSent', 'bodySent', 'headers', 'bodyChunkReceived', 'trailers', 'error']
  .map(name => 'undici:request:' + name)

const buffers = fields => fields.flat().map(field => Buffer.from(field, 'latin1'))

// 同一个请求的诊断消息共用 request 对象。接收块是解压前的传输字节，和 ReadableStream 消费进度分开。
export function fetchDiagnostics(req, headers, length, original) {
  if (!events.some(name => diagnostics.hasSubscribers(name))) return
  const { origin, protocol, pathname, search } = new URL(req.url)
  const { method } = req
  const names = new Map()
  for (const [key, field] of original) names.set(key, field.name)
  const fields = []
  for (const key of new Set([...names.keys(), ...Object.keys(headers)])) {
    if (['content-length', 'host', 'connection', 'transfer-encoding'].includes(key)) continue
    const name = key === 'sec-fetch-mode' ? key : names.get(key) ?? key
    fields.push(name, headers[key])
  }
  const emptyBody = !req.body && ['POST', 'PUT', 'PATCH'].includes(method)
  const request = {
    origin, protocol, method, path: pathname + search, headers: fields, completed: false, aborted: false,
    contentType: headers['content-type'] ?? null, idempotent: method === 'GET' || method === 'HEAD',
    blocking: method !== 'HEAD', contentLength: headers['content-length'] !== undefined
      ? Number(headers['content-length']) : length ?? (emptyBody ? 0 : null),
  }
  let sent = false
  function publish(name, extra) {
    const key = 'undici:request:' + name
    if (diagnostics.hasSubscribers(key)) diagnostics.channel(key).publish({ request, ...extra })
  }
  publish('create')
  return {
    send(chunk) {
      if (chunk?.length && !sent) publish('bodyChunkSent', { chunk })
    },
    sent(body) {
      if (sent || request.aborted) return
      if (body?.length) publish('bodyChunkSent', { chunk: Uint8Array.from(body) })
      sent = true
      publish('bodySent')
    },
    headers({ status, statusText, headers }) {
      publish('headers', { response: { statusCode: status, statusText: statusText ?? '', headers: buffers(headers) } })
    },
    receive(chunk) {
      if (chunk?.length && !request.aborted) publish('bodyChunkReceived', { chunk })
    },
    finish(trailers = []) {
      if (request.completed || request.aborted) return
      request.completed = true
      publish('trailers', { trailers: buffers(trailers) })
    },
    fail(error) {
      if (request.completed || request.aborted) return
      publish('error', { error })
      request.aborted = true
    },
  }
}
