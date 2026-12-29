import { prepareProfile, INSTALL_ANCHOR } from '@deepseek-ai/dsh/profile-boot'
import { boot, getDshRuntimeVersion, PluginPackages, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { join } from 'node:path'

// 每个版本独占一棵 node_modules。由 Cordis 使用标准包解析，无需桌面 Node 的内部加载器扩展。
export async function start(workspace = process.cwd()) {
  const profile = prepareProfile('web')
  const startedBundles = profile.layers.map(layer => layer.packageName)
  if (!startedBundles.includes('@deepseek-ai/dsh-base') || !startedBundles.includes('@deepseek-ai/dsh-web-app')) {
    throw Error('Missing DSH web profile: ' + profile.skippedBundles.map(bundle => bundle.packageName).join(', '))
  }
  const info = {
    name: 'web', home: resolveDshHome(), cwd: workspace, dir: profile.dir, patchPath: profile.patchPath,
    installAnchor: INSTALL_ANCHOR, startedBundles, runtimeVersion: getDshRuntimeVersion(),
    overlayPaths: [], telemetryDisabledEnv: '1',
  }
  const patches = readProfilePatches('dsh', info, profile)
  // 热替换依赖桌面加载器。版本更新在新会话中生效，登录地址只交给当前 WebView。
  patches.push(
    { id: 'hmr', disabled: true },
    { id: 'web-runtime', config: { printUrl: false, openBrowser: false, surfaceContext: true } },
  )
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
    const origin = ctx.webServer.getOrigin()
    const address = new URL(origin)
    if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port) {
      throw Error('Expected a loopback DSH listener')
    }
    return {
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
