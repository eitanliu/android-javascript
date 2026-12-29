import { prepareProfile, INSTALL_ANCHOR } from '@deepseek-ai/dsh/profile-boot'
import { boot, getDshRuntimeVersion, PluginPackages, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 只交付用户在模型配置中保存的来源。地址路径、请求头和凭据保留在 DSH。
function modelOrigins(ctx) {
  const origins = new Set()
  function add(value) {
    if (typeof value !== 'string' || !URL.canParse(value)) return
    const url = new URL(value)
    if (url.username || url.password || url.port === '0') return
    if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin)
  }
  for (const { ns, user } of ctx.settings.describe({ redactSecrets: true })) {
    if (ns === 'llm-deepseek') add(user?.baseURL)
    if (ns === 'llm-pi-ai') {
      for (const provider of Object.values(user?.providers ?? {})) add(provider?.baseURL)
    }
  }
  return [...origins]
}

// 每个版本独占一棵 node_modules。由 Cordis 使用标准包解析，无需桌面 Node 的内部加载器扩展。
export async function start(workspace = process.cwd(), onModelOrigins) {
  const profile = prepareProfile('web')
  const startedBundles = profile.layers.map(layer => layer.packageName)
  if (!startedBundles.includes('@deepseek-ai/dsh-base') || !startedBundles.includes('@deepseek-ai/dsh-web-app')) {
    throw Error('Missing DSH web profile: ' + profile.skippedBundles.map(bundle => bundle.packageName).join(', '))
  }
  const info = {
    name: 'web', home: resolveDshHome(), cwd: workspace, dir: profile.dir, patchPath: profile.patchPath,
    installAnchor: INSTALL_ANCHOR, startedBundles, runtimeVersion: getDshRuntimeVersion(),
    // 设置编辑器重新组合配置时也必须应用同一覆盖层。
    overlayPaths: [fileURLToPath(new URL('./android.patch.yml', import.meta.url))],
    telemetryDisabledEnv: '1',
  }
  const patches = readProfilePatches('dsh', info, profile)
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }])
  const ctx = await boot('dsh', join(profile.dir, 'cordis.yml'), patches, async host => {
    host.provide('profileContext', info)
    host.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
    await host.plugin(PluginPackages)
    provideCmdline(host, {
      args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
      exit: () => void host.fiber.dispose(),
    })
  })
  try {
    if (onModelOrigins) {
      const refresh = () => onModelOrigins(modelOrigins(ctx))
      ctx.on('app-boot/config-reload', refresh)
      await refresh()
    }
    // Android 没有桌面 Documents 目录。首次使用时沿用宿主授权的工作目录，保留已有工作区。
    await ctx.workspaceRegistry.initializeDefault(async () => workspace)
    const origin = ctx.webServer.getOrigin()
    const address = new URL(origin)
    if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port) {
      throw Error('Expected a loopback DSH listener')
    }
    return {
      ctx,
      port: Number(address.port),
      version: info.runtimeVersion,
      ownerLink() {
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
        const url = new URL(entries.find(item => item.open).url)
        if (url.origin !== origin || !url.searchParams.has('token')) throw Error('Invalid DSH entry')
        return url.href
      },
      close: () => ctx.fiber.dispose(),
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
