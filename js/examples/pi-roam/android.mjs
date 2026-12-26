import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { WORKER } from './node_modules/@earendil-works/pi-roam/dist/src/install.js'
import { openServer } from './server.mjs'
import { endpoint } from './endpoint.mjs'

// 保留独立插件及浏览器资源。只在请求相应类型的构建结果时载入。
async function cached(file) {
  const data = await readFile('/cache/' + file + '.json', 'utf8')
  return JSON.parse(data, (key, value) => value?.$bytes ? Buffer.from(value.$bytes, 'base64') : value)
}

async function configure(settings) {
  if (!settings?.model) return
  const { api, model: id, apiKey } = settings
  // models.json 使用 $ 表示变量、! 表示命令。连接设置里的输入始终是字面量。
  const key = apiKey.replaceAll('$', () => '$$').replace(/^!/, () => '$!')
  const provider = {
    name: 'Pi AI', api, baseUrl: endpoint(settings.baseUrl, api),
    models: [{ id, name: id, input: ['text'], reasoning: false }],
  }
  if (key) provider.apiKey = key
  if (api === 'openai-completions') provider.compat = { supportsStore: false }
  await mkdir('/pi', { recursive: true, mode: 0o700 })
  await writeFile('/pi/models.json', JSON.stringify({ providers: { android: provider } }), { mode: 0o600 })
}

export async function start(settings) {
  process.env.HOME = '/home'
  await configure(settings)
  const manifest = await cached('manifest')
  // 服务会列举插件和字体目录。先读取 TSX 入口与字体，插件由构建接口生成的脚本执行。
  await Promise.all(manifest.preload.map(file => readFile('/' + file)))
  await mkdir('/state/roam/server', { recursive: true, mode: 0o700 })
  // 搜索插件在 vm.Script 的同步回调中开库。先由可等待的脚本入口装入同一数据库。
  const search = new DatabaseSync('/state/roam/server/search.sqlite')
  const server = await openServer('/state/roam', process.env.HOME, {
    onError(event) {
      // 错误对象可能携带请求内容，只报告类型和插件名称。
      console.error('Roam:', event.kind, event.error?.kind, event.error?.object, event.plugin)
    },
    // 系统引擎不接受桌面 Node 的 V8 启动参数。保留发布包的进程入口和默认启动器。
    worker: { entry: WORKER.entry, execArgv: [] },
    facetCache: {
      async facet(plugin, kind) {
        const built = await cached('facets/' + plugin.name + '-' + kind)
        if (built.plugin !== plugin.name || built.facet !== kind) throw Error('Unexpected plugin facet')
        return built
      },
    },
    memo: {
      async base() {
        const base = manifest.base
        const files = new Map()
        for (const [name, mime] of base.files) {
          files.set(name, { mime, bytes: await readFile('/cache/web' + name) })
        }
        return { ...base, files, inputs: new Map() }
      },
    },
  }, '/pi')
  search.close()
  return server
}
