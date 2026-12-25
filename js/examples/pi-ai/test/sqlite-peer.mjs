import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { inspectSqlite, resumeSqlite } from './sqlite-recovery.mjs'

// 只接收显式启动的离线算术样本，实际使用 Node.js 的 SQLite 驱动和默认线程沙箱。
const serial = process.argv[2]
assert.ok(serial, 'Provide the target Android device serial')
const directory = await mkdtemp(join(tmpdir(), 'android-sqlite-'))
try {
  const device = spawn('adb', [
    '-s', serial, 'shell', 'am', 'instrument', '-w',
    '-e', 'class', 'com.eitanliu.javascript.PiDurableTest#recoverDefaultWorkerFromSqlite',
    '-e', 'sqlitePeer', 'node', 'com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner',
  ], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 180000 })
  const exit = once(device, 'close')
  const parts = []
  let ticket
  let length
  let passed = false
  for await (const line of createInterface({ input: device.stdout })) {
    const info = /^SQLITE ticket (\d+) (\{.*\})$/.exec(line)
    const part = /^SQLITE data ([a-zA-Z0-9+/=]+)$/.exec(line)
    if (info) {
      length = Number(info[1])
      ticket = JSON.parse(info[2])
    } else if (part) parts.push(Buffer.from(part[1], 'base64'))
    else if (line.includes('OK (1 test)')) passed = true
    else if (/Error in |Exception:/.test(line)) console.error(line.slice(0, 180))
  }
  assert.equal((await exit)[0], 0)
  assert.ok(ticket && passed)
  const database = Buffer.concat(parts)
  assert.equal(database.length, length)
  const file = join(directory, 'session.sqlite')
  await writeFile(file, database)
  const pending = await inspectSqlite(file, ticket)
  assert.equal(pending.integrity, 'ok')
  assert.equal(pending.journal, 'wal')
  assert.equal(pending.status, 'placed')
  assert.deepEqual(await resumeSqlite(file, ticket, 5), {
    status: 'done', delivery: 'delivered', reason: 'signal', product: 42,
    answer: '47', sameSubmission: true, duplicateCalls: 0, products: 0, next: '84',
  })
  const completed = await inspectSqlite(file, ticket)
  assert.equal(completed.status, 'done')
  assert.equal(completed.integrity, 'ok')
  console.log('Android → Node.js SQLite recovery passed. Database bytes', length, 'results 47 and 84, no repeated multiplication.')
} finally {
  await rm(directory, { recursive: true })
}
