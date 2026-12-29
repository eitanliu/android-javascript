import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const output = join(process.argv[2], 'pi-ai')
const testing = process.argv[3] === 'test'
const workspace = process.argv[3] === 'workspace'
const files = new Set()
const packages = new Set()
const root = fileURLToPath(new URL('.', import.meta.url))

// 只跟踪 Node 实际加载的文件，保留源码、包边界、条件导出与 JSON 模型目录，交给运行库自行解析。
const hooks = registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:')) {
      let file = relative(root, fileURLToPath(url)).split(sep).join('/')
      if (!file.startsWith('node_modules/')) throw Error('Unexpected npm source ' + file)
      if (file.endsWith('/isexe/windows.js')) file = dirname(file) + '/mode.js'
      files.add(file)
      const dir = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)[0]
      packages.add(dir)
      for (let parent = dirname(file); parent.length >= dir.length; parent = dirname(parent)) {
        const manifest = parent + '/package.json'
        if (existsSync(manifest)) files.add(manifest)
      }
    }
    return next(url, context)
  },
})
try {
  await import('@earendil-works/pi-ai')
  await import('@earendil-works/pi-ai/models')
  await import('@earendil-works/pi-ai/providers/openai')
  await import('@earendil-works/pi-ai/providers/faux')
  await import('@earendil-works/pi-ai/providers/all')
  await import('@earendil-works/pi-ai/api/openai-responses')
  await import('@earendil-works/pi-ai/api/openai-completions')
  await import('@earendil-works/pi-ai/api/anthropic-messages')
  await import('@earendil-works/pi-durable')
  await import('@earendil-works/pi-durable/codemode')
  await import('@earendil-works/pi-durable/storage/jsonl/node')
  await import('@earendil-works/pi-durable/storage/sqlite/node')
  await import('@earendil-works/pi-codemode')
  await import('@earendil-works/pi-codemode/worker')
  await import('@earendil-works/pi-codemode/portable')
  if (workspace) {
    // 已在应用里的模块留在 Node 的加载缓存里，测试 APK 只补充工具和 MCP 实际加载的依赖。
    files.clear()
    packages.clear()
    await import('@earendil-works/pi-durable/tools')
    await import('@earendil-works/pi-mcp')
  }
  if (testing) {
    await import('@earendil-works/chord')
    await import('@earendil-works/chord/output')
    await import('@earendil-works/chord/sqlite/node')
    await import('@earendil-works/pi-codemode/discovery')
    await import('@earendil-works/pi-durable/env')
    await import('@earendil-works/pi-durable/env/node')
    await import('@earendil-works/pi-durable/tools')
    await import('@earendil-works/pi-durable/tool-search')
    await import('@earendil-works/pi-durable/storage/jsonl')
    await import('@earendil-works/pi-durable/storage/indexeddb')
    await import('@earendil-works/pi-durable/storage/sqlite')
    await import('@earendil-works/pi-durable/storage/sqlite/cloudflare')
    await import('@earendil-works/pi-durable/storage/store')
    await import('@earendil-works/pi-durable/images/fit')
    await import('@earendil-works/pi-durable/images/node')
    await import('@earendil-works/pi-durable/images/pi-images')
    await import('@earendil-works/pi-durable/images/pi-images/node')
    await import('@earendil-works/pi-durable/testing')
    await import('@earendil-works/pi-ai/api/openai-decisions')
    await import('@earendil-works/pi-ai/api/openrouter-images')
    await import('@earendil-works/pi-ai/api/openrouter-chat-images')
    await import('@earendil-works/pi-ai/api/pi-image')
    await import('openai')
    await import('@anthropic-ai/sdk')
  }
} finally {
  hooks.deregister()
}

const notices = []
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  // Pi 的 npm 包只声明 MIT，完整许可取自对应版本的上游仓库。
  const license = name.startsWith('@earendil-works/') ? 'LICENSE.pi'
    : ['LICENSE', 'LICENSE.md', 'license'].map(file => join(dir, file)).find(existsSync)
  notices.push(name + '@' + version + '\n' + await readFile(license, 'utf8'))
  if (name === '@earendil-works/pi-schema') {
    notices.push(await readFile(dir + '/THIRD_PARTY_NOTICES/typebox-LICENSE', 'utf8'))
  }
  if (name === '@earendil-works/pi-mcp') {
    notices.push(await readFile(dir + '/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt', 'utf8'))
  }
  if (name === 'quickjs-wasi') {
    // 与该版本 WASM 一起发布的 QuickJS-NG 引擎有独立许可。
    notices.push('QuickJS-NG\n' + await readFile('LICENSE.quickjs', 'utf8'))
  }
  if (name === '@earendil-works/pi-images') {
    notices.push(await readFile(dir + '/LICENSE', 'utf8'), await readFile(dir + '/THIRD-PARTY.md', 'utf8'))
  }
}
if (!workspace) {
  files.add('lookup.mjs')
  files.add('quick-start.mjs')
  files.add('chat.mjs')
  files.add('endpoint.mjs')
  files.add('durable.mjs')
  files.add('durable-chat.mjs')
  files.add('codemode.mjs')
  files.add('isolated.mjs')
  files.add('codemode-worker.mjs')
  files.add('recovery.mjs')
  files.add(relative(root, fileURLToPath(import.meta.resolve('quickjs-wasi/quickjs.wasm'))).split(sep).join('/'))
}
if (testing) {
  files.add('node_modules/@silvia-odwyer/photon/photon_rs_bg.wasm')
  files.add('node_modules/@earendil-works/pi-durable/dist/images/node-worker.js')
  files.add('node_modules/@earendil-works/pi-images/pi-images.wasm')
  files.add('node_modules/@earendil-works/pi-durable/dist/images/pi-images/node-worker.js')
  files.add('test/examples/observe.mjs')
  files.add('test/environment.mjs')
  files.add('test/conformance.mjs')
  files.add('test/interruption.mjs')
  files.add('test/durable.mjs')
  files.add('test/durable-exchange.mjs')
  files.add('test/recovery.mjs')
  files.add('test/sqlite-recovery.mjs')
  files.add('test/offline.mjs')
  files.add('test/exchange.mjs')
  files.add('test/operations.mjs')
  files.add('test/service.mjs')
  files.add('test/image-operations.mjs')
  files.add('test/image-service.mjs')
  files.add('test/image-fixtures.mjs')
  files.add('test/responses.mjs')
}
// 只重建本任务生成的目录，切换测试和示例配置时不能留下已移除的依赖或测试脚本。
if (resolve(output) === resolve(root)) throw Error('Asset output cannot be the npm source directory')
const fixtures = join(process.argv[2], 'pi-fixtures')
await rm(output, { recursive: true, force: true })
await rm(fixtures, { recursive: true, force: true })
for (const dir of new Set([...files].map(dirname))) await mkdir(join(output, dir), { recursive: true })
for (const file of [...files].sort()) await copyFile(join(root, file), join(output, file))
await writeFile(join(output, 'NOTICE.txt'), notices.join('\n\n'))
if (testing) {
  const { offline } = await import('./test/offline.mjs')
  const { attachment } = await import('./test/operations.mjs')
  const { writeSamples } = await import('./test/image-fixtures.mjs')
  const { replies, expected, refusal, toolReplies, durableReplies } = await import('./test/responses.mjs')
  const { record, recordImages, recordOperation } = await import('./test/record.mjs')
  const conversations = {}
  for (const api of Object.keys(toolReplies)) conversations[api] = await record(api)
  await mkdir(fixtures, { recursive: true })
  const { durableFixtures, isolatedFixture, workerFixture } = await import('./test/durable.mjs')
  await writeFile(join(fixtures, 'durable.json'), JSON.stringify(await durableFixtures()))
  await writeFile(join(fixtures, 'isolated.json'), JSON.stringify(await isolatedFixture()))
  // 默认沙箱在 terminate 后解除线程保活，生成器仍需等最后的 exit 回执，避免顶层 await 以 13 退出。
  let watchdog
  try {
    const failed = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(Error('Worker fixture did not settle')), 30000)
    })
    const worker = await Promise.race([workerFixture(), failed])
    await writeFile(join(fixtures, 'worker.json'), JSON.stringify(worker))
  } finally {
    clearTimeout(watchdog)
  }
  const { recordRecovery } = await import('./test/record-recovery.mjs')
  const recovery = await recordRecovery(join(fixtures, 'recovery'))
  await writeFile(join(fixtures, 'recovery.json'), JSON.stringify(recovery))
  const { recordSqlite } = await import('./test/record-sqlite.mjs')
  const database = await recordSqlite(join(fixtures, 'sqlite'))
  await writeFile(join(fixtures, 'sqlite.json'), JSON.stringify(database))
  await writeFile(join(fixtures, 'expected.json'), JSON.stringify(await offline()))
  await writeFile(join(fixtures, 'responses.json'), JSON.stringify({ replies, expected, refusal }))
  await writeFile(join(fixtures, 'conversations.json'), JSON.stringify(conversations))
  const durableChat = {}
  const { durableFailures } = await import('./test/durable-exchange.mjs')
  for (const api of Object.keys(durableReplies)) {
    durableChat[api] = { ...await record(api, true), failures: await durableFailures(api) }
  }
  await writeFile(join(fixtures, 'durable-chat.json'), JSON.stringify(durableChat))
  const operations = {}
  for (const name of ['openai', 'anthropic', 'classify']) operations[name] = await recordOperation(name)
  await writeFile(join(fixtures, 'operations.json'), JSON.stringify(operations))
  await writeFile(join(fixtures, 'attachment.bin'), attachment)
  await mkdir(join(fixtures, 'images'), { recursive: true })
  await writeSamples(join(fixtures, 'images'))
  await writeFile(join(fixtures, 'images.json'), JSON.stringify(await recordImages()))
}
