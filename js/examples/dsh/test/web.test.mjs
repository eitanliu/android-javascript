import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import './assets/dsh-messages.mjs'

// 原生 Node 使用同一应用入口、官方 Web 插件和登录地址，模型仅访问回环测试服务。
test('serveWebProfile', { timeout: 120000 }, async t => {
  const home = await mkdtemp(join(import.meta.dirname, '..', '.dsh-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const { start } = await import('../host.mjs')
  const changes = []
  const app = await start(home, origins => { changes.push(origins) })
  t.after(() => app.close())
  const root = 'http://127.0.0.1:' + app.port
  const link = app.ownerLink()
  assert.ok(link.startsWith(root + '/'))
  const login = await fetch(link, { redirect: 'manual' })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  const page = await fetch(root, { headers: { cookie } })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('__DSH_BOOT__'))
  assert.ok(html.includes('@deepseek-ai/dsh-client-ui-chat'))
  const script = html.match(/src="([^"]+\.js)"/)?.[1]
  assert.ok(script)
  const response = await fetch(new URL(script, root), { headers: { cookie } })
  assert.equal(response.status, 200)
  assert.ok((await response.arrayBuffer()).byteLength > 0)
  const stream = await globalThis.verifyDshMessages(app.ctx)
  assert.deepEqual(stream, [1, true, ['Hello ', 'DSH'], true])
  assert.ok(changes.some(origins => origins.some(origin => origin.startsWith('http://127.0.0.1:'))))
  assert.deepEqual(changes.at(-1), [])

  // 用同目录原子替换模拟外部编辑，下一次解析必须读取文件中的新值。
  const file = join(process.env.DSH_HOME, '.credentials.yaml')
  const key = 'DSH_RELOAD_KEY'
  await app.ctx.credentials.set(key, 'before-test-value')
  const document = await readFile(file, 'utf8')
  await writeFileAtomic(file, document.replace('before-test-value', 'after-test-value'), { mode: 0o600 })
  const deadline = Date.now() + 10000
  while ((await app.ctx.credentials.resolve(key))?.value !== 'after-test-value') {
    if (Date.now() > deadline) assert.fail('Credential replacement was not observed')
    await delay(100)
  }
  assert.equal((await app.ctx.credentials.describe(key)).source, 'file')
})
