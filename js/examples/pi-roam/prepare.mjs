import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = import.meta.dirname
const output = resolve(process.argv[2], 'pi-roam')
const prefix = 'node_modules/@earendil-works/'
const installed = prefix + 'pi-roam/'
const preload = []
const files = new Set(['server.mjs', 'android.mjs', 'mcp-origins.mjs'])
const resources = new Set()
const local = file => relative(root, file).split(sep).join('/')

function track(name) {
  if (!name.startsWith('node_modules/')) return
  // Windows 构建机加载 windows.js，Android 上的 isexe 则按文件权限判断可执行性。
  if (name.endsWith('/isexe/windows.js')) name = dirname(name) + '/mode.js'
  const dir = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(name)[0]
  for (let parent = dirname(name); parent.length >= dir.length; parent = dirname(parent)) {
    const manifest = parent + '/package.json'
    if (existsSync(manifest)) files.add(manifest)
  }
  if (/\.[tj]sx$/.test(name)) {
    resources.add(name)
    preload.push(name)
  } else if (/\.(?:wasm|node)$/.test(name)) resources.add(name)
  else files.add(name)
}

// 仅为本机对照测试记录发布入口加载的模块，设备由应用内编译器单独生成。
const hooks = registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:')) track(local(fileURLToPath(url)))
    return next(url, context)
  },
})
const { openServer } = await import('./server.mjs').finally(() => hooks.deregister())
const { buildFacet } = await import('@earendil-works/chord/plugins')
const manifest = JSON.parse(await readFile(installed + 'package.json'))
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'))
assert.equal(manifest.version, lock.packages[installed.slice(0, -1)].version)
const version = manifest.version

for (const name of await readdir(installed + 'plugins', { recursive: true })) {
  const entry = name.split(sep).join('/')
  if (/(^|\/)(?:server|web|worker|plugin|package)\.(?:m?[tj]sx?|json)$/.test(entry)) {
    track(installed + 'plugins/' + entry)
  }
}
for (const entry of await readdir(installed + 'src/web/public', { recursive: true, withFileTypes: true })) {
  if (entry.isFile()) resources.add(local(join(entry.parentPath, entry.name)))
}
for (const name of await readdir(prefix + 'elanor-fonts', { recursive: true })) {
  const entry = name.split(sep).join('/')
  if (/(^|\/)niphra/i.test(entry)) {
    const file = prefix + 'elanor-fonts/' + entry
    preload.push(file)
    resources.add(file)
  }
}
track(prefix + 'elanor-fonts/package.json')
track(prefix + 'design-tokens/package.json')
resources.add(local(fileURLToPath(import.meta.resolve('@earendil-works/design-tokens/pi.css'))))

assert.notEqual(output, root)
await rm(output, { recursive: true, force: true })
async function destination(folder, name) {
  const dir = join(output, folder)
  const path = resolve(dir, name)
  assert.ok(path.startsWith(dir + sep))
  await mkdir(dirname(path), { recursive: true })
  return path
}
async function save(name, bytes) {
  resources.add(name)
  await writeFile(await destination('resources', name), bytes)
}
for (const file of files) await copyFile(file, await destination('modules', file))
for (const file of resources) await copyFile(file, await destination('resources', file))
const facets = new Set()

// 调用官方构建接口。缓存只保留插件产物，开发机的输入路径、登录链接和数据库都不写入资源。
let base
const directory = await mkdtemp(join(tmpdir(), 'roam-'))
try {
  const home = join(directory, 'home')
  await mkdir(home)
  const server = await openServer(join(directory, 'state'), home, {
    facetCache: {
      async facet(plugin, kind, options, context) {
        const built = await buildFacet(plugin, kind, options, context)
        assert.equal(built.kind, 'script', plugin.name + '/' + kind)
        const key = plugin.name + '-' + kind
        const data = {
          ...built, inputs: [], copied: [], tops: [], links: [],
          assets: built.assets.map(asset => ({ ...asset, bytes: { $bytes: Buffer.from(asset.bytes).toString('base64') } })),
        }
        const json = JSON.stringify(data)
        assert.ok(!json.includes(root) && !json.includes(directory), 'Unexpected absolute path in ' + key)
        await save('cache/facets/' + key + '.json', json)
        facets.add(key)
        return built
      },
    },
    memo: {
      async base(request, build) {
        const result = await build()
        const routes = []
        for (const [path, { bytes, mime }] of result.files) {
          await save('cache/web' + path, bytes)
          routes.push([path, mime])
        }
        base = { hash: result.hash, script: result.script, style: result.style, preload: result.preload, files: routes }
        return result
      },
    },
  })
  try {
    const scripts = await server.workerScripts()
    const response = await fetch('http://127.0.0.1:' + server.port + '/')
    assert.equal(response.status, 200)
    assert.match(await response.text(), /Pi Roam/)
    const { plugins } = await server.command('plugin-list')
    assert.ok(plugins.some(p => p.name === 'pi.sign-in'))
    const manifests = [...files].filter(file => file.startsWith(installed + 'plugins/') && file.endsWith('/plugin.json'))
    assert.equal(manifests.length, plugins.length, 'Fixture manifests must match the installed Roam plugins')
    await server.owner()
    assert.ok(base?.files.length > 0 && scripts.length > 0)
    await save('cache/manifest.json', JSON.stringify({ base, version, preload }))
    console.log('Pi Roam', version, 'plugins', plugins.length, 'facets', facets.size, 'web files', base.files.length)
  } finally {
    await server.close()
  }
} finally {
  await rm(directory, { recursive: true, force: true })
}

await writeFile(join(output, 'resources.json'), JSON.stringify([...resources].sort()))
