import { readFile } from 'node:fs/promises'
import { WORKER } from './node_modules/@earendil-works/pi-roam/dist/src/install.js'
import { openServer } from './server.mjs'

// 保留独立插件及浏览器资源。只在请求相应类型的构建结果时载入。
async function cached(file) {
  const data = await readFile('/cache/' + file + '.json', 'utf8')
  return JSON.parse(data, (key, value) => value?.$bytes ? Buffer.from(value.$bytes, 'base64') : value)
}

export async function start() {
  process.env.HOME = '/home'
  const manifest = await cached('manifest')
  // 服务会列举插件和字体目录。先读取 TSX 入口与字体，插件由构建接口生成的脚本执行。
  await Promise.all(manifest.preload.map(file => readFile('/' + file)))
  return openServer('/pi', process.env.HOME, {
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
  })
}
