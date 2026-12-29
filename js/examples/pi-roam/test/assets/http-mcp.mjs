import { once } from 'node:events'
import { createServer } from 'node:http'

const finish = {
  name: 'finish', description: 'Return the final number for a workspace receipt.',
  inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
  outputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
}

// 独立的 Streamable HTTP 服务，初始化和发现用 JSON，工具调用以 SSE 分段回包。
globalThis.openTestMcp = async function openMcp() {
  const events = []
  async function accept(req, res) {
    if (req.url !== '/mcp' || req.headers.origin) return res.writeHead(403).end()
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks))
    events.push({ method, name: params?.name, value: params?.arguments?.value })
    if (id === undefined) return res.writeHead(202).end()
    const json = result => res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') return json({
      protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'counter', version: '1.0.0' },
    })
    if (method === 'ping') return json({})
    if (method === 'tools/list') return json({ tools: [finish] })
    if (method !== 'tools/call' || params?.name !== finish.name) {
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }))
    }
    const input = params.arguments?.value
    if (!Number.isSafeInteger(input)) return json({ isError: true, content: [{ type: 'text', text: 'Integer required' }] })
    const value = input + 17
    const result = { content: [{ type: 'text', text: String(value) }], structuredContent: { value } }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.write('event: message\ndata: ')
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n')
  }
  const server = createServer((req, res) => accept(req, res).catch(() => res.destroy()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/mcp', events,
    async close() {
      const stopped = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await stopped
    },
  }
}
