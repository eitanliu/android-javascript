import { appendFile, readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

// 真实 stdio 服务。只读取本次工作目录的命令产物，按行保留实际收到的方法和工具名。
const inspect = {
  name: 'inspect', description: 'Read checked.txt and return its numeric receipt.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
}
async function respond({ id, method, params }) {
  await appendFile('stdio.jsonl', JSON.stringify({ method, name: params?.name }) + '\n')
  if (id === undefined) return
  const ok = result => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') return ok({
    protocolVersion: '2025-11-25', capabilities: { tools: {} },
    serverInfo: { name: 'workspace', version: '1.0.0' },
  })
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: [inspect] })
  if (method === 'tools/call' && params?.name === inspect.name) {
    const match = /^ticket=(\d+) stage=ready$/.exec((await readFile('checked.txt', 'utf8').catch(() => '')).trim())
    if (!match) return ok({ isError: true, content: [{ type: 'text', text: 'No completed ticket' }] })
    const value = Number(match[1]) + 3
    return ok({ content: [{ type: 'text', text: String(value) }], structuredContent: { value } })
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const reply = await respond(JSON.parse(line))
  if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
}
