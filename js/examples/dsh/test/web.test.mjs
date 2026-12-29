import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import './assets/dsh-messages.mjs'

// 原生 Node 使用同一应用入口、官方 Web 插件和登录地址，隔离个人配置且不调用模型。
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
})
