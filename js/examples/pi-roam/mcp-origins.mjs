import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context'
import { RolePlaces, sessionOf, ThingsList, untilAborted } from '@earendil-works/pi-roam/v1'
import { McpServerKind } from '@earendil-works/pi-roam/v1/mcp'
import { People, ThingBlocks, Things } from '@earendil-works/pi-roam/v1/server'
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions'
import { McpFileStatus } from './node_modules/@earendil-works/pi-roam/dist/plugins/mcp/file-status.js'

function include(origins, address) {
  if (!address || !URL.canParse(address)) return
  const url = new URL(address)
  if (url.username || url.password || url.port === '0') return
  if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin)
}

// 只观察当前用户可见的服务与官方策略判定。读取连接对象会实际启动程序，因此这里不持有连接。
export async function observeMcpOrigins(host, publish) {
  const { context, cancel } = withCancel(BACKGROUND_CONTEXT)
  const ready = Promise.withResolvers()
  const task = host.root(async root => {
    const { person, name } = await (await root.get(People, {})).owner({}, root)
    const under = await (await root.get(Things, {})).pi({}, root)
    return host.root(async ctx => {
      const params = { under, kind: '', containers: false, makes: '', activity: false }
      const places = await (await ctx.get(RolePlaces, params)).list.watch(ctx)
      const lists = new Map()
      const policies = new Map()
      const files = new Map()
      let previous
      let pending = Promise.resolve()

      async function follow(current, ids, get) {
        for (const [id, watch] of current) {
          if (ids.has(id)) continue
          current.delete(id)
          await watch.stop()
        }
        for (const id of ids) {
          if (current.has(id)) continue
          const watch = await get(id)
          current.set(id, watch)
          watch.start(changed)
        }
      }

      async function update() {
        if (context.abortSignal.aborted) return
        const kind = McpServerKind.name
        const visible = new Set()
        const sessions = new Set()
        for (const row of places.value.rows) {
          visible.add(row.workspace)
          if (row.kind === SessionWorkspace.name) sessions.add(sessionOf(row.workspace))
        }
        await follow(lists, visible, async workspace =>
          (await ctx.get(ThingsList, { workspace, kind, from: 'here' })).list.watch(ctx))
        const ids = new Set()
        for (const watch of lists.values()) {
          for (const row of watch.value.rows) {
            if (row.letIn && !row.hidden && !row.blocked) ids.add(row.thing)
          }
        }
        await follow(policies, ids, async thing => (await root.get(ThingBlocks, { thing, kind })).judged.watch(root))
        // Worker 自行应用机器和项目开关、文件覆盖和设备策略。读取其报告不会唤醒已停止的 Worker。
        await follow(files, sessions, async session => (await root.get(McpFileStatus, { session })).status.watch(root))
        const origins = new Set()
        for (const { value } of policies.values()) {
          if (!value.block && value.runs?.kind === 'url') include(origins, value.runs.url)
        }
        for (const { value } of files.values()) {
          if (value?.kind !== 'known') continue
          for (const place of value.places) {
            for (const server of place.servers) include(origins, server.http?.url)
          }
        }
        const list = [...origins].sort()
        const next = JSON.stringify(list)
        if (next === previous) return
        await publish(list)
        previous = next
      }

      function changed() {
        pending = pending.then(update).catch(async () => {
          if (context.abortSignal.aborted) return
          previous = undefined
          await publish([])
          console.error('Roam: MCP origin update failed')
        })
        return pending
      }
      try {
        places.start(changed)
        pending = pending.then(update)
        await pending
        ready.resolve()
        await untilAborted(ctx)
      } finally {
        await pending.catch(() => {})
        await Promise.all([places, ...lists.values(), ...policies.values(), ...files.values()].map(watch => watch.stop()))
        await publish([])
      }
    }, root, { principal: { kind: 'person', person, name } })
  }, context)
  task.catch(ready.reject)
  await ready.promise
  return async () => {
    cancel()
    await task.catch(() => {})
  }
}
