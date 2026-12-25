import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { toolConversation } from './exchange.mjs'
import { toolReplies } from './responses.mjs'
import { attachment, classify, files } from './operations.mjs'
import { startService } from './service.mjs'
import { imageOperations } from './image-operations.mjs'
import { startImageService } from './image-service.mjs'
import { writeSamples } from './image-fixtures.mjs'

// 只使用专属临时目录。保存请求字段和结果，图片本身按文件独立放入测试资源。
export async function recordImages() {
  const directory = await mkdtemp(join(tmpdir(), 'images-'))
  let service
  try {
    await writeSamples(directory)
    service = await startImageService(directory)
    const result = await imageOperations(service.origin, directory)
    return { requests: service.requests, result }
  } finally {
    await service?.close()
    await rm(directory, { recursive: true })
  }
}

// 同一份服务和客户端脚本还会在设备上分属两个独立会话。
export async function recordOperation(name) {
  const first = Promise.withResolvers()
  const service = await startService(first.resolve)
  let directory
  try {
    let result
    if (name === 'classify') {
      result = await classify(service.origin)
    } else {
      directory = await mkdtemp(join(tmpdir(), 'upload-'))
      const file = join(directory, 'attachment.bin')
      await writeFile(file, attachment)
      result = await files(service.origin, name, file, () => first.promise)
    }
    return { result, requests: service.requests }
  } finally {
    await service.close()
    if (directory) await rm(directory, { recursive: true })
  }
}

// 在回环服务记录原生 Node 实际收到的协议负载，供设备逐项比较，不记录主机、凭据或客户端标识。
export async function record(api) {
  const replies = toolReplies[api]
  const requests = []
  const server = createServer((req, res) => {
    json(req).then(body => {
      const reply = replies[requests.length]
      if (!reply) {
        res.writeHead(400).end()
        return
      }
      requests.push({ path: req.url, method: req.method, body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(reply.first)
      res.end(reply.last)
    }).catch(error => res.destroy(error))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const result = await toolConversation(api, 'http://127.0.0.1:' + server.address().port)
    return { requests, replies, result }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
