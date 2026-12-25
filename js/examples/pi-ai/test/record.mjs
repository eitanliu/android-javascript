import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { toolConversation } from './exchange.mjs'
import { toolReplies } from './responses.mjs'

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
