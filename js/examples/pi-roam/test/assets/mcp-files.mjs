import { mkdir, writeFile } from 'node:fs/promises'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { sessionOf, until, withTicks } from '@earendil-works/pi-roam/v1'
import { ThisDevice } from '@earendil-works/pi-roam/v1/environments'
import { makeWorkspace, OneThing, People, Things } from '@earendil-works/pi-roam/v1/server'
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions'

// 使用两个不同来源确认开关、实际连接、工具发现与 Worker 退出时的授权回收。
globalThis.verifyMcpFiles = async (server, home, { McpFilesKind, McpFileStatus }, check) => {
  const context = withAbortSignal(AbortSignal.timeout(45000), BACKGROUND_CONTEXT)
  const { host } = server
  const first = await globalThis.openTestMcp()
  const second = await globalThis.openTestMcp()
  const folder = home + '/project'
  async function configure(path, name, url) {
    await mkdir(path, { recursive: true })
    await writeFile(path + '/mcp.json', JSON.stringify({ mcpServers: { [name]: { url } } }))
  }
  try {
    await configure(home + '/.config/pi', 'machine', first.url)
    await configure(folder + '/.pi', 'project', second.url)
    await host.root(async root => {
      const { person, name } = await (await root.get(People, {})).owner({}, root)
      const things = await root.get(Things, {})
      const pi = await things.pi({}, root)
      const device = await root.get(OneThing, { kind: ThisDevice.name })
      const machine = await until(device.thing, id => id !== '', root)
      const { workspace } = await makeWorkspace(things, SessionWorkspace, {
        workspace: pi, name: 'Files', by: { kind: 'person', person },
        input: { shared: false, location: { kind: 'folder', location: { machine, folder } } },
      }, root)
      const session = sessionOf(workspace)
      const board = await root.get(McpFileStatus, { session })
      async function connected(name) {
        await until(board.status, state => {
          const servers = state?.places?.find(place => place.folder === folder)?.servers
          return servers?.length === 1 && servers[0].name === name && servers[0].status.kind === 'connected' &&
            servers[0].tools.some(tool => tool.name === 'finish')
        }, root)
      }
      const hold = await server.openWorker(session)
      try {
        await connected('machine')
        await check(first.url, true)
        await check(second.url, false)
        if (second.events.length) throw Error('PROJECT_STARTED_EARLY')
        const one = await root.get(OneThing, { kind: McpFilesKind.name })
        const thing = await until(one.thing, id => id !== '', root)
        await host.root(async ctx => {
          const config = await ctx.get(McpFilesKind.contract, { workspace: pi, thing })
          await withTicks(config, 'edit').set({ machineFile: false, projectFile: true }, ctx)
        }, root, { principal: { kind: 'person', person, name } })
        await connected('project')
        await check(first.url, false)
        await check(second.url, true)
      } finally {
        hold.release()
        await hold.runner.stop(session)
      }
      await check(second.url, false)
    }, context)
    for (const { events } of [first, second]) {
      if (!events.some(event => event.method === 'tools/list')) throw Error('MCP_TOOLS_NOT_LISTED')
    }
  } finally {
    await Promise.all([first.close(), second.close()])
  }
}
