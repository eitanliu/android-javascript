import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import loopback from '../../../test/loopback.cjs'
import sandbox from '../../../test/sandbox.cjs'
import { nativeSqlitePolicy } from '../android.mjs'
import { openServer } from '../server.mjs'
import { WORKER } from '../node_modules/@earendil-works/pi-roam/dist/src/install.js'

// 只断言凭据是否存在，避免断言失败时把一次性链接或会话令牌写入报告。
async function visit(server) {
  const origin = 'http://127.0.0.1:' + server.port
  const url = new URL(await server.owner())
  assert.ok(url.origin === origin && url.hash.length > 1)
  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /localStorage/)
  const redeem = () => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ token: url.hash.slice(1) }),
  })
  const response = await redeem()
  assert.equal(response.status, 200)
  const signIn = await response.json()
  assert.ok(signIn.open === '/' && typeof signIn.token === 'string')
  const used = await redeem()
  assert.ok(!(await used.json()).token)
  const home = await fetch(origin, { headers: { authorization: 'Bearer ' + signIn.token } })
  assert.equal(home.status, 200)
  const html = await home.text()
  assert.ok(html.includes('Pi Roam'))
  const script = /<script[^>]+src="([^"]+\.js)"/.exec(html)?.[1]
  assert.ok(script?.startsWith('/_chord/'))
  const resource = await fetch(origin + script)
  assert.equal(resource.status, 200)
  assert.match(resource.headers.get('content-type') ?? '', /javascript/)
  assert.ok((await resource.arrayBuffer()).byteLength > 0)
  const { plugins } = await server.command('plugin-list')
  assert.equal(plugins.length, 44)
  for (const name of ['pi.search', 'pi.context']) assert.equal(plugins.find(p => p.name === name).state, 'off')
  for (const name of ['pi.files', 'pi.sign-in', 'pi.control']) assert.ok(plugins.some(p => p.name === name))
  const workers = await server.workerScripts()
  assert.equal(workers.length, 27)
  return plugins.map(({ name, state }) => [name, state])
}

async function checkWorker({ runner, session, release }) {
  try {
    while (runner.state()[session]?.status === 'starting') await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(runner.state()[session]?.status, 'running')
    assert.equal((await runner.reload(BACKGROUND_CONTEXT)).hosts.length, 0)
  } finally {
    release()
    await runner.stop(session)
  }
  assert.equal(runner.state()[session], undefined)
  return session
}

// 新库启动后立即验证文件账户。只在本地检查绑定，不请求模型服务。
test('resolveSavedModelOnFirstStart', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-model-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = join(dir, 'home')
  const config = join(dir, 'config')
  await mkdir(home)
  await mkdir(config)
  const profile = { api: 'openai-responses', baseUrl: 'https://api.example.com/v1', apiKey: 'sample-key' }
  const model = 'example-model'
  const android = { ...profile, name: 'Pi AI', models: [{ id: model, name: model, input: ['text'], reasoning: false }] }
  await writeFile(join(config, 'models.json'), JSON.stringify({ providers: { android } }))
  const server = await openServer(join(dir, 'state'), home, {}, config)
  try {
    assert.equal(await server.verifyConnection({ ...profile, model }), true)
  } finally {
    await server.close()
  }
})

// 原生从官方发布物构建，兼容层从 APK 的待打包目录加载，同一组请求核对插件、登录和网页资源。
test('servePublishedRoam', { timeout: 120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'home'))
  // 项目基线 Node 24 没有这项 V8 内存开关。官方 Node 26 验证保留完整的默认参数。
  const worker = process.versions.node.startsWith('24.')
    ? { ...WORKER, execArgv: WORKER.execArgv.filter(flag => flag !== '--managed-zone-memory') }
    : WORKER
  const admin = await nativeSqlitePolicy(join(dir, 'policy'))
  const start = () => openServer(join(dir, 'state'), join(dir, 'home'), { worker, admin })
  const server = await start()
  let expected
  let session
  try {
    expected = await visit(server)
    const path = join(dir, 'home', 'note.txt')
    await writeFile(path, 'from Node')
    await server.withFiles(async (files, ctx) => {
      const result = await files.read({ path }, ctx)
      assert.equal(result.text, 'from Node')
      await files.makeFolder({ path: join(dir, 'home', 'project') }, ctx)
      assert.ok((await readdir(join(dir, 'home'))).includes('project'))
    })
    session = await checkWorker(await server.startWorker('JavaScript'))
  } finally {
    await server.close()
  }
  const restored = await start()
  try {
    assert.equal(await checkWorker(await restored.openWorker(session)), session)
    await restored.withFiles(async (files, ctx) => {
      const result = await files.read({ path: join(dir, 'home', 'note.txt') }, ctx)
      assert.equal(result.text, 'from Node')
    })
  } finally {
    await restored.close()
  }
  const root = resolve(process.env.ROAM_ASSETS ?? '../../../app/build/generated/assets/prepareDebugPiRoamAssets', 'pi-roam')
  const modules = {}
  const wasmFiles = {}
  const src = join(root, 'modules')
  for (const entry of await readdir(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    modules[relative(src, file).split(sep).join('/')] = await readFile(file, 'utf8')
  }
  for (const file of JSON.parse(await readFile(join(root, 'resources.json')))) {
    wasmFiles[file] = () => readFile(join(root, 'resources', file))
  }
  // Windows 没有 POSIX 身份接口，给隔离的内存文件系统提供一致的非特权身份。
  const identity = process.platform === 'win32'
    ? { uid: 10000, gid: 10000, euid: 10000, egid: 10000, groups: [10000] }
    : Object.fromEntries(['uid', 'gid', 'euid', 'egid', 'groups'].map(key => [key, process['get' + key]()]))
  const run = await sandbox(modules, {}, {
    socketTransport: loopback(t).transport, memoryFileSystem: true, identity,
    useProcessFileOwner: true, useNodeReleaseMetadata: true, wasmFiles,
  })
  t.after(run.close)
  const port = await run("import {start} from './android.mjs'; globalThis.server = await start(); server.port", true)
  try {
    const actual = await visit({
      port,
      owner: () => run('server.owner()'),
      command: async name => JSON.parse(await run('server.command(' + JSON.stringify(name) + ')')),
      workerScripts: async () => ({ length: Number(await run('(await server.workerScripts()).length', true)) }),
    })
    assert.deepEqual(actual, expected)
  } finally {
    await run('server.close()')
  }
})
