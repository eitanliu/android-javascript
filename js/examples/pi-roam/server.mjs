import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { sessionOf, until } from '@earendil-works/pi-roam/v1'
import { ThisDevice } from '@earendil-works/pi-roam/v1/environments'
import { Files } from '@earendil-works/pi-roam/v1/files'
import { COMPATIBLE_TYPE, CompatibleKind } from '@earendil-works/pi-roam/v1/providers'
import { makeWorkspace, OneThing, People, Things, thingIdFor } from '@earendil-works/pi-roam/v1/server'
import { SessionStart, SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions'
import { ModelProviderAccount, ModelProviderStore, ModelsKeeper, ProviderSetup } from './node_modules/@earendil-works/pi-roam/dist/plugins/providers/own.server.js'
import { openConfig } from './node_modules/@earendil-works/pi-roam/dist/src/config/config-reader.js'
import { configPlaces, NO_ADMIN } from './node_modules/@earendil-works/pi-roam/dist/src/config/places.js'
import { inOneDirectory, openPiDirs } from './node_modules/@earendil-works/pi-roam/dist/src/files.js'
import { PLUGINS, WORKER, version } from './node_modules/@earendil-works/pi-roam/dist/src/install.js'
import { ASK_MS, askServer } from './node_modules/@earendil-works/pi-roam/dist/src/local-socket.js'
import { pluginPolicyOf } from './node_modules/@earendil-works/pi-roam/dist/src/plugin-policy.js'
import { startServer } from './node_modules/@earendil-works/pi-roam/dist/src/server.js'
import { observeMcpOrigins } from './mcp-origins.mjs'

// 两端都从发布包的服务入口启动，保留其目录校验、插件发现、登录流程和 HTTP 监听。
export async function openServer(directory, home, { onMcpOrigins, admin = NO_ADMIN, ...options } = {}, configuration = directory) {
  const context = BACKGROUND_CONTEXT
  const dirs = await openPiDirs({ ...inOneDirectory(directory), config: configuration }, [])
  const config = await openConfig(await configPlaces(dirs.config, admin), context)
  const policy = await pluginPolicyOf(config.boot, config.reader.adminPlaces, home, context)
  const server = await startServer({
    dirs, config, policy, home, shipped: [{ path: PLUGINS }], installed: true,
    bases: { kind: 'installed' }, port: 0, host: '127.0.0.1', version: version(), worker: WORKER,
    supervised: false, failedStarts: [], modelCatalogOrigin: null,
    onStop() {},
    onError(event) { console.error('Pi Roam', event.kind) },
    ...options,
  }, context)
  const stopObserving = onMcpOrigins && await observeMcpOrigins(server.runtime.host, onMcpOrigins).catch(async error => {
    await server.close(context)
    throw error
  })
  async function command(name, args = null) {
    const result = await askServer(server.dataDir, { kind: 'command', name, args }, ASK_MS)
    if (result.kind !== 'answered' || result.answer.kind !== 'answer') {
      throw Error('Pi Roam command failed: ' + name + ' (' + (result.answer?.kind ?? result.kind) + ')')
    }
    return result.answer.value
  }
  async function openWorker(session) {
    const runner = await server.runner.now(context)
    const hold = await server.runtime.host.get(SessionStart, { session }, context)
    return { runner, session, release: () => hold.release() }
  }
  return {
    host: server.runtime.host,
    port: server.port,
    version: version(),
    command,
    async owner() {
      const url = new URL(await command('owner-link'))
      if (url.origin !== 'http://127.0.0.1:' + server.port || !url.hash) throw Error('Invalid local sign-in link')
      return url.href
    },
    workerScripts: () => server.runtime.workerScripts(context),
    openWorker,
    async verifyConnection({ api, model, apiKey, baseUrl }) {
      return server.runtime.host.root(async ctx => {
        const workspace = await (await ctx.get(Things, {})).pi({}, ctx)
        const provider = thingIdFor(workspace, CompatibleKind, 'android')
        // ProviderSetup 只在首次打开时判断来源。新库要先等文件配置登记完成，避免把它识别成应用内账户。
        const keeper = await ctx.get(ModelsKeeper, {})
        await until(keeper.settled, providers => providers.includes(provider), ctx)
        const setup = await ctx.get(ProviderSetup, { provider })
        await until(setup.setup, value => value.kind === 'file', ctx)
        const account = await ctx.get(ModelProviderAccount, { provider, providerType: COMPATIBLE_TYPE })
        const bound = await account.bound({ model }, ctx)
        if (!bound || bound.definition.baseUrl !== baseUrl || bound.definition.api !== api) return false
        const store = await ctx.get(ModelProviderStore, {})
        const result = await store.request({ provider, model, modelRevision: bound.revision }, ctx)
        return apiKey === undefined ? !!result.auth.apiKey : result.auth.apiKey === apiKey
      }, context)
    },
    async withFiles(action) {
      const host = server.runtime.host
      return host.root(async root => {
        const { person, name } = await (await root.get(People, {})).owner({}, root)
        const workspace = await (await root.get(Things, {})).pi({}, root)
        const device = await root.get(OneThing, { kind: ThisDevice.name })
        const machine = await until(device.thing, value => value !== '', root)
        return host.root(async ctx => {
          const files = await ctx.get(Files, { workspace, machine })
          return action(files, ctx)
        }, root, { principal: { kind: 'person', person, name } })
      }, context)
    },
    async startWorker(name) {
      const host = server.runtime.host
      const session = await host.root(async ctx => {
        const things = await ctx.get(Things, {})
        const { workspace } = await makeWorkspace(things, SessionWorkspace, {
          workspace: await things.pi({}, ctx), name, by: { kind: 'plugin', plugin: 'sample.android' },
          input: { shared: false },
        }, ctx)
        return sessionOf(workspace)
      }, context)
      return openWorker(session)
    },
    async close() {
      try {
        await stopObserving?.()
      } finally {
        await server.close(context)
      }
    },
  }
}
