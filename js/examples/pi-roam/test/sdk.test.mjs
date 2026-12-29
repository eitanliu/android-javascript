import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import './assets/http-mcp.mjs'
import './assets/workspace-turns.mjs'
import './assets/sdk-workspace.mjs'

// 只固定模型发出的调用。文件、系统命令、两个 MCP 服务、Code Mode 与存储均实际运行。
function scripted({ sdk, previous }) {
  const models = createModels()
  const local = fauxProvider()
  models.setProvider(local.provider)
  const responses = []
  function action(name, args, answer) {
    const call = fauxToolCall(name, args, { id: 'call_' + responses.length })
    responses.push(fauxAssistantMessage(call, { stopReason: 'toolUse' }), fauxAssistantMessage(answer))
  }
  if (previous) responses.push(fauxAssistantMessage('12345698'))
  else {
    action('read', { path: 'proof.txt' }, '12345678')
    action('write', { path: 'task.txt', content: 'ticket=12345678 stage=draft' }, 'WRITTEN')
    action('edit', { path: 'task.txt', edits: [{ oldText: 'stage=draft', newText: 'stage=ready' }] }, 'EDITED')
    action('bash', { command: 'cat task.txt > checked.txt && cat checked.txt' }, '12345678')
    if (sdk === 'ai') {
      action('mcp__workspace__inspect', {}, '12345681')
      action('mcp__counter__finish', { value: 12345681 }, '12345698')
    } else {
      action('codemode', { code: 'text((await tools.mcp__workspace__inspect({})).value)' }, '12345681')
      action('codemode', { code: 'text((await tools.mcp__counter__finish({value:12345681})).value)' }, '12345698')
    }
  }
  local.setResponses(responses)
  return { models, model: local.getModel() }
}

for (const sdk of ['ai', 'durable']) {
  // 关闭后从原目录重开，删除工作文件并验证历史对话中的最后一个回答。
  test(sdk + 'Workspace', { timeout: 60000 }, async t => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'sdk-workspace-')))
    t.after(() => rm(base, { recursive: true, force: true }))
    const home = join(base, 'work')
    await mkdir(home)
    await writeFile(join(home, 'proof.txt'), '12345678')
    await copyFile(new URL('./assets/workspace-mcp.mjs', import.meta.url), join(home, 'workspace-mcp.mjs'))
    const service = await globalThis.openTestMcp()
    const config = { home, directory: join(base, 'state'), sdk, proof: '12345678', mcp: service.url }
    try {
      const { rounds } = await globalThis.verifySdkWorkspace(config, scripted, () => {})
      assert.deepEqual(rounds.map(item => item.phase), ['read', 'write', 'edit', 'bash', 'stdio', 'http'])
      for (const item of rounds) assert.ok(item.match && item.verified && item.calls === 1 && item.results === 1, item.phase)
      assert.equal(await readFile(join(home, 'checked.txt'), 'utf8'), 'ticket=12345678 stage=ready')
      assert.equal(service.events.find(event => event.method === 'tools/call').value, 12345681)
    } finally {
      await service.close()
    }
    await rm(home, { recursive: true })
    await mkdir(home)
    const restored = await globalThis.verifySdkWorkspace({ ...config, previous: true, proof: '12345698' }, scripted)
    assert.equal(restored.history, sdk === 'ai' ? 24 : 25)
    assert.equal(restored.rounds[0].calls, 0)
    assert.ok(restored.rounds[0].match)
  })
}
