import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'

const usage = { input_tokens: 18, output_tokens: 4, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } }
const answers = [
  { name: 'done', type: 'predicate', probability: 0.9 },
  { name: 'progress', type: 'score', score: 2, confidence: 0.85 },
  {
    name: 'action', type: 'choice', choice: 'write', confidence: 0.8,
    probabilities: [{ value: 'read', probability: 0.2 }, { value: 'write', probability: 0.8 }],
  },
]

// 只使用 Node 标准模块。设备在独立会话中监听回环端口，SDK 所在的会话仅获得请求该来源的权限。
export async function startService(received) {
  const requests = []
  const stored = []
  let attempts = 0
  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) }
    const anthropic = url.searchParams.has('beta')
    record.authorized = anthropic ? req.headers['x-api-key'] === 'local-fixture' :
      req.headers.authorization === 'Bearer local-fixture'
    requests.push(record)
    function reply(status, body, type = 'application/json') {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': type, 'content-length': bytes.length, connection: 'close' })
      res.end(bytes)
    }
    if (url.pathname === '/v1/decisions') {
      record.input = JSON.parse((await buffer(req)).toString())
      if (++attempts === 1) {
        res.setHeader('retry-after-ms', '1')
        return reply(429, { error: { message: 'retry' } })
      }
      return reply(200, { answers: attempts === 2 ? answers : answers.slice(1), usage })
    }
    if (url.pathname === '/v1/files' && req.method === 'POST') {
      const headers = { 'content-type': req.headers['content-type'] }
      const parts = []
      for await (const part of req) {
        parts.push(part)
        if (!anthropic && stored.length === 1 && !record.first && Buffer.concat(parts).includes(Buffer.of(0, 255, 13, 10, 0xe9))) {
          record.first = true
          await received()
        }
      }
      const form = await new Response(Buffer.concat(parts), { headers }).formData()
      const file = form.get('file')
      const bytes = Buffer.from(await file.bytes())
      record.file = [file.name, file.type, bytes.toString('hex')]
      record.purpose = form.get('purpose')
      const metadata = { id: 'file_' + (stored.length + 1), filename: file.name, bytes: file.size }
      stored.push({ metadata, bytes })
      return reply(200, metadata)
    }
    if (url.pathname === '/v1/files/file_1/content') return reply(200, stored[0].bytes, 'application/octet-stream')
    if (url.pathname === '/v1/files') {
      const cursor = url.searchParams.get(anthropic ? 'page' : 'after')
      const index = cursor ? stored.findIndex(item => item.metadata.id === cursor) + 1 : 0
      if (cursor && !index) return reply(400, { error: { message: 'invalid cursor' } })
      const entry = stored[index].metadata
      const more = index + 1 < stored.length
      return reply(200, anthropic
        ? { data: [entry], next_page: more ? entry.id : null }
        : { data: [entry], first_id: entry.id, last_id: entry.id, has_more: more })
    }
    return reply(404, { type: 'error', error: { type: 'not_found_error', message: 'missing file' } })
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      res.writeHead(500, { 'content-type': 'text/plain', connection: 'close' })
      res.end(error.message)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    requests,
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
