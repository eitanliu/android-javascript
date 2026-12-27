import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BACKGROUND_CONTEXT, until, withTicks } from '@earendil-works/pi-roam/v1'
import { McpServerKind } from '@earendil-works/pi-roam/v1/mcp'
import { makeThing, People, Things } from '@earendil-works/pi-roam/v1/server'
import { openServer } from '../server.mjs'
import { McpFilesKind } from '../node_modules/@earendil-works/pi-roam/dist/plugins/mcp/files-kind.js'
import { McpFileStatus } from '../node_modules/@earendil-works/pi-roam/dist/plugins/mcp/file-status.js'
import { WORKER } from '../node_modules/@earendil-works/pi-roam/dist/src/install.js'
import './assets/http-mcp.mjs'
import './assets/mcp-clients.mjs'
import './assets/mcp-files.mjs'

const openMcp = globalThis.openTestMcp

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw Error('UNEXPECTED_MCP_ORIGINS')
}

// 新建、修改、删除 Roam 中的 HTTP 服务时只同步当前来源，不把整条 URL 或登录信息交给权限列表。
test('followConfiguredOrigins', { timeout: 60000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'roam-config-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  await mkdir(home)
  const first = await openMcp()
  const second = await openMcp()
  const changes = []
  const server = await openServer(join(base, 'state'), home, {
    onMcpOrigins(list) { changes.push(list) },
  })
  async function expect(url) {
    const expected = url ? [new URL(url).origin] : []
    await waitFor(() => JSON.stringify(changes.at(-1)) === JSON.stringify(expected))
  }
  try {
    const { host } = server
    await host.root(async root => {
      const { person, name } = await (await root.get(People, {})).owner({}, root)
      const things = await root.get(Things, {})
      const workspace = await things.pi({}, root)
      const { thing } = await makeThing(things, McpServerKind, {
        workspace, name: 'Counter', by: { kind: 'person', person },
        input: { transport: { kind: 'http', url: first.url } },
      }, root)
      await expect(first.url)
      await host.root(async ctx => {
        const ref = await ctx.get(McpServerKind.contract, { workspace, thing })
        await until(withTicks(ref, 'read').status, value => value.kind === 'connected', ctx)
        await withTicks(ref, 'configure').setTransport({ transport: { kind: 'http', url: second.url } }, ctx)
        await expect(second.url)
      }, root, { principal: { kind: 'person', person, name } })
      await things.remove({ thing }, root)
      await expect(null)
    }, BACKGROUND_CONTEXT)
    assert.deepEqual(changes.at(-1), [])
  } finally {
    await server.close()
    await Promise.all([first.close(), second.close()])
  }
})

// 真实 Worker 读取机器和项目的配置，并在改动开关后自动切换来源。
test('followWorkerFileOrigins', { timeout: 90000 }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'roam-worker-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  await mkdir(home)
  const saved = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
  })
  const worker = process.versions.node.startsWith('24.')
    ? { ...WORKER, execArgv: WORKER.execArgv.filter(flag => flag !== '--managed-zone-memory') }
    : WORKER
  let allowed = []
  const server = await openServer(join(base, 'state'), home, { worker, onMcpOrigins(list) { allowed = list } })
  try {
    await globalThis.verifyMcpFiles(server, home, { McpFilesKind, McpFileStatus }, (url, expected) =>
      waitFor(() => allowed.includes(new URL(url).origin) === expected))
    assert.deepEqual(allowed, [])
  } finally {
    await server.close()
  }
})

// 不连接模型。用 Roam 发布包的客户端验证两种 MCP 传输，失败的工具回执不应中断连接。
test('workspaceMcpTransports', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roam-mcp-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await copyFile(new URL('./assets/workspace-mcp.mjs', import.meta.url), join(directory, 'workspace-mcp.mjs'))
  const service = await openMcp()
  try {
    await globalThis.verifyMcpClients(directory, service)
  } finally {
    await service.close()
  }
})
