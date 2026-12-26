import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { sessionOf, until } from '@earendil-works/pi-roam/v1'
import { ThisDevice } from '@earendil-works/pi-roam/v1/environments'
import { Files } from '@earendil-works/pi-roam/v1/files'
import { makeWorkspace, OneThing, People, Things } from '@earendil-works/pi-roam/v1/server'
import { SessionStart, SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions'
import { openConfig } from './node_modules/@earendil-works/pi-roam/dist/src/config/config-reader.js'
import { configPlaces, NO_ADMIN } from './node_modules/@earendil-works/pi-roam/dist/src/config/places.js'
import { inOneDirectory, openPiDirs } from './node_modules/@earendil-works/pi-roam/dist/src/files.js'
import { PLUGINS, WORKER, version } from './node_modules/@earendil-works/pi-roam/dist/src/install.js'
import { ASK_MS, askServer } from './node_modules/@earendil-works/pi-roam/dist/src/local-socket.js'
import { pluginPolicyOf } from './node_modules/@earendil-works/pi-roam/dist/src/plugin-policy.js'
import { startServer } from './node_modules/@earendil-works/pi-roam/dist/src/server.js'

// 两端都从发布包的服务入口启动，保留其目录校验、插件发现、登录流程和 HTTP 监听。
export async function openServer(directory, home, options = {}) {
  const context = BACKGROUND_CONTEXT
  const dirs = await openPiDirs(inOneDirectory(directory), [])
  const config = await openConfig(await configPlaces(dirs.config, NO_ADMIN), context)
  const policy = await pluginPolicyOf(config.boot, config.reader.adminPlaces, home, context)
  const server = await startServer({
    dirs, config, policy, home, shipped: [{ path: PLUGINS }], installed: true,
    bases: { kind: 'installed' }, port: 0, host: '127.0.0.1', version: version(), worker: WORKER,
    supervised: false, failedStarts: [], modelCatalogOrigin: null,
    onStop() {},
    onError(event) { console.error('Pi Roam', event.kind) },
    ...options,
  }, context)
  async function command(name, args = null) {
    const result = await askServer(server.dataDir, { kind: 'command', name, args }, ASK_MS)
    if (result.kind !== 'answered' || result.answer.kind !== 'answer') {
      throw Error('Pi Roam command failed: ' + name + ' (' + (result.answer?.kind ?? result.kind) + ')')
    }
    return result.answer.value
  }
  return {
    port: server.port,
    version: version(),
    command,
    async owner() {
      const url = new URL(await command('owner-link'))
      if (url.origin !== 'http://127.0.0.1:' + server.port || !url.hash) throw Error('Invalid local sign-in link')
      return url.href
    },
    workerScripts: () => server.runtime.workerScripts(context),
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
      const runner = await server.runner.now(context)
      const session = await host.root(async ctx => {
        const things = await ctx.get(Things, {})
        const { workspace } = await makeWorkspace(things, SessionWorkspace, {
          workspace: await things.pi({}, ctx), name, by: { kind: 'plugin', plugin: 'sample.android' },
          input: { shared: false },
        }, ctx)
        return sessionOf(workspace)
      }, context)
      const hold = await host.get(SessionStart, { session }, context)
      return { runner, session, release: () => hold.release() }
    },
    close: () => server.close(context),
  }
}
