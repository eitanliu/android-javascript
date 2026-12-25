import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { textReplies } from './responses.mjs'
import { gradient } from './image-fixtures.mjs'

const replies = textReplies('红色圆形', '、蓝色方形')
const usage = {
  prompt_tokens: 12, completion_tokens: 8, total_tokens: 20,
  prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
  completion_tokens_details: { image_tokens: 7, reasoning_tokens: 1 },
}

// 两种格式的固定响应只测试 SDK 协议和二进制传递，不依赖真实推理。请求中的图片须完整匹配样本才缩写。
export async function startImageService(directory) {
  const png = (await readFile(join(directory, 'circle.png'))).toString('base64')
  const jpeg = (await readFile(join(directory, 'square.jpg'))).toString('base64')
  const circle = 'data:image/png;base64,' + png
  const square = 'data:image/jpeg;base64,' + jpeg
  const known = new Map([[png, 'circle.png'], [jpeg, 'square.jpg'], [circle, 'png-url'], [square, 'jpeg-url']])
  const large = (await readFile(join(directory, 'gradient.png'))).toString('base64')
  known.set('data:image/png;base64,' + large, 'gradient-url')
  const requests = []
  async function handle(req, res) {
    const { pathname, search } = new URL(req.url, 'http://127.0.0.1')
    const [mode, ...segments] = pathname.slice(1).split('/')
    const path = segments.join('/')
    const authorized = path === 'messages' ? req.headers['x-api-key'] === 'local-fixture'
      : req.headers.authorization === 'Bearer local-fixture'
    if (req.method === 'GET' && pathname === '/download/circle.png') {
      requests.push({ method: req.method, path: pathname, authorized })
      const bytes = Buffer.from(png, 'base64')
      res.writeHead(200, {
        'content-type': 'image/png; Name="Circle, One.png"; invalid',
        'content-length': bytes.length, connection: 'close',
      })
      res.write(bytes.subarray(0, 5))
      res.end(bytes.subarray(5))
      return
    }
    const body = await json(req)
    const input = JSON.parse(JSON.stringify(body, (_, value) => known.get(value) ?? value))
    const record = { method: req.method, path: pathname + search, authorized, input }
    requests.push(record)
    function reply(data, status = 200) {
      const payload = Buffer.from(JSON.stringify(data))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length, connection: 'close' })
      // 故意在 Base64 的四字符组中间断开，不能按网络块独立解码。
      const offset = payload.indexOf(png.slice(0, 12))
      if (offset < 0) res.end(payload)
      else {
        res.write(payload.subarray(0, offset + 5))
        res.end(payload.subarray(offset + 5))
      }
    }
    if (mode === 'limited') return reply({ error: { message: 'image rate limit' } }, 429)
    if (mode === 'cancel') {
      req.socket.once('close', () => { record.disconnected = true })
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.write('{"data":[{"b64_json":"iVBORw0KGgo')
      return
    }
    if (mode === 'large') return reply({ data: [{ b64_json: large, media_type: 'image/png' }], usage })
    if (mode === 'render' && path === 'image') {
      const width = 384
      const height = body.options?.aspectRatio === '16:9' ? 216 : width
      const data = gradient(width, height, 6).toString('base64')
      return reply({ responseId: body.options.sessionId, output: [{ type: 'image', data, mimeType: 'image/png' }] })
    }
    if (mode === 'invalid') {
      if (path === 'images') return reply({ data: [{ b64_json: png }], usage })
      if (path === 'image') return reply({ output: [{ type: 'image', mimeType: 'image/png' }] })
      return reply({ choices: [{ finish_reason: 'content_filter' }], usage })
    }
    if (path === 'images') {
      return reply({ data: [{ b64_json: png, media_type: 'image/png' }, { b64_json: square }], usage })
    }
    if (path === 'image') {
      return reply({
        responseId: 'image-1',
        output: [
          { type: 'text', text: '两张图' },
          { type: 'image', data: png, mimeType: 'image/png' },
          { type: 'image', data: jpeg, mimeType: 'image/jpeg' },
        ],
        usage: { input: 7, cacheRead: 3, cacheWrite: 2, output: 8, reasoning: 1, imageOutput: 7, totalTokens: 20 },
      })
    }
    if (path === 'chat/completions' && body.modalities) {
      const message = { content: '两张图', images: [{ image_url: { url: circle } }, { image_url: square }] }
      return reply({ id: 'chat-1', choices: [{ finish_reason: 'stop', message }], usage })
    }
    if (path === 'decisions') {
      return reply({ answers: [{ name: 'match', type: 'predicate', probability: 0.98 }], usage: { input_tokens: 17, output_tokens: 1 } })
    }
    const response = Object.values(replies).find(item => item.path === req.url)
    if (!response) return reply({ error: { message: 'Unknown route' } }, 404)
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
    res.write(response.first)
    res.end(response.last)
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(error => res.destroy(error))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    requests,
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
