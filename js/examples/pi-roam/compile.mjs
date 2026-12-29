import esbuild from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const root = esbuild.workingDirectory

async function save(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

// 保留包入口及运行时的动态加载。构建入口文件，另用依赖图选取同版 npm 的实际模块。
export async function entries(target, files, additional) {
  const outdir = root + '/release/' + target
  const options = { absWorkingDir: root, platform: 'node', target: 'es2022', format: 'esm' }
  const compiled = await esbuild.build({
    ...options, entryPoints: files, outdir, outExtension: { '.js': '.mjs' },
  })
  for (const file of compiled.outputFiles) await save(file.path, file.contents)
  const imports = [...files.map(file => './' + file), ...additional].map(name => 'import ' + JSON.stringify(name))
  const graph = await esbuild.build({
    ...options, stdin: { contents: imports.join('\n'), resolveDir: root },
    bundle: true, metafile: true, treeShaking: false, outdir,
  })
  return Object.keys(graph.metafile.inputs).filter(name => name.startsWith('node_modules/'))
}

// 由所选版本发布的 Chord 读取插件清单、校验导入、编译各类插件和计算摘要。
export async function plugins() {
  // Chord 在独立 VM 中读取 CSS 类名表。只把这个临时模块的默认导出交付成普通值，
  // 避免将 esbuild 生成的 getter 函数跨 VM 传递。
  esbuild.configureBuild(options => {
    if (options.stdin && options.format === 'cjs' && options.plugins?.some(p => p.name === 'chord-css-module')) {
      return {
        ...options,
        banner: { js: '(() => {' },
        footer: { js: 'module.exports = { default: { ...module.exports.default } }; })()' },
      }
    }
    return options
  })
  const { KINDS } = await import('./node_modules/@earendil-works/pi-roam/dist/src/app.js')
  const { PLUGIN_API, PLUGIN_HOSTS } = await import('./node_modules/@earendil-works/pi-roam/dist/src/install.js')
  const { discoverPlugins, buildFacet, HostExports } = await import('@earendil-works/chord/plugins')
  const { WEB_PREFIX } = await import('@earendil-works/chord/surfaces')
  const { BACKGROUND_CONTEXT: context } = await import('@earendil-works/chord/context')
  const dir = root + '/node_modules/@earendil-works/pi-roam'
  const roots = [{ path: dir + '/plugins', installed: true }]
  const found = await discoverPlugins(roots, { kinds: Object.keys(KINDS) }, context)
  if (found.problems.length || !found.plugins.length) throw Error('Incomplete plugin discovery')
  const api = { ...PLUGIN_API, files: { ...PLUGIN_API.files, dir } }
  // 编译会话没有预先加载服务端和 Worker。由 Chord 在本次安装目录解析宿主导出，供所有插件共用。
  const hostExports = HostExports && PLUGIN_HOSTS ? new HostExports({ ...PLUGIN_HOSTS, dir }) : undefined
  const total = found.plugins.reduce((sum, plugin) => sum + Object.keys(plugin.facets).length, 0)
  let count = 0
  for (const plugin of found.plugins) {
    for (const kind of Object.keys(plugin.facets)) {
      const options = { ...KINDS[kind], plugins: found.plugins, api, hostExports, publicPath: WEB_PREFIX + 'assets/' }
      const built = await buildFacet(plugin, kind, options, context)
      if (built.kind !== 'script') throw Error(plugin.name + '/' + kind + ': ' + built.errors.join('\n'))
      const data = {
        ...built, inputs: [], copied: [], tops: [], links: [],
        assets: built.assets.map(asset => ({ ...asset, bytes: { $bytes: Buffer.from(asset.bytes).toString('base64') } })),
      }
      await save(root + '/release/pi-roam/resources/cache/facets/' + plugin.name + '-' + kind + '.json', JSON.stringify(data))
      await host.progress(++count, total)
    }
  }
  return { plugins: found.plugins.length, scripts: count }
}

// 在本地会话中直接调用 Chord 的页面构建入口，路由、静态分块和版本摘要由上游生成。
export async function page() {
  const { buildHere } = await import('./node_modules/@earendil-works/chord/dist/node/surfaces/bundle.js')
  const { WEB_PREFIX } = await import('@earendil-works/chord/surfaces')
  const { WEB_ENTRY } = await import('./node_modules/@earendil-works/pi-roam/dist/src/install.js')
  const bundle = await buildHere({
    entry: root + WEB_ENTRY, platform: 'browser', prefix: WEB_PREFIX, resolution: { conditions: [] },
  })
  const files = []
  for (const [path, item] of bundle.files) {
    await save(root + '/release/pi-roam/resources/cache/web' + path, item.bytes)
    files.push([path, item.mime])
  }
  const { hash, script, style, preload } = bundle
  return { hash, script, style, preload, files }
}
