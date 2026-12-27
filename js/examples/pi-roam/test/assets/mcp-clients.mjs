import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { McpClient, StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-roam/v1/server'

// 使用同一连接先触发工具错误，再补齐输入重试，最后检查两端都还能响应 ping。
globalThis.verifyMcpClients = async (cwd, service) => {
  const create = () => new McpClient({ name: 'workspace', version: '1.0.0' })
  const local = create()
  const remote = create()
  const start = service.events.length
  try {
    await local.connect(new StdioTransport({ command: process.execPath, args: ['workspace-mcp.mjs'], cwd }))
    await remote.connect(new StreamableHttpTransport({ url: service.url }))
    assert.deepEqual((await local.listTools()).map(tool => tool.name), ['inspect'])
    assert.deepEqual((await remote.listTools()).map(tool => tool.name), ['finish'])
    assert.equal((await local.callTool('inspect', {})).isError, true)
    assert.equal((await remote.callTool('finish', {})).isError, true)
    await writeFile(cwd + '/checked.txt', 'ticket=12345678 stage=ready')
    const receipt = await local.callTool('inspect', {})
    assert.equal(receipt.structuredContent.value, 12345681)
    const result = await remote.callTool('finish', receipt.structuredContent)
    assert.equal(result.structuredContent.value, 12345698)
    assert.equal(result.content[0].text, '12345698')
    await Promise.all([local.ping(), remote.ping()])
    const log = await readFile(cwd + '/stdio.jsonl', 'utf8')
    const methods = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call', 'ping']
    assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).method), methods)
    assert.deepEqual(service.events.slice(start).map(item => item.method), methods)
  } finally {
    await Promise.allSettled([local.close(), remote.close()])
  }
}
