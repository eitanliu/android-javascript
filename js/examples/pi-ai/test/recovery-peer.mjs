import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { resume } from '../recovery.mjs'
import { observe } from './recovery.mjs'

// 执行已安装的离线测试，用原生 Node.js 接续在 Android 系统沙箱中挂起的任务。
const serial = process.argv[2]
assert.ok(serial, 'Provide the target Android device serial')
const directory = await mkdtemp(join(tmpdir(), 'android-durable-'))
try {
  const device = spawn('adb', [
    '-s', serial, 'shell', 'am', 'instrument', '-w',
    '-e', 'class', 'com.eitanliu.javascript.PiDurableTest#recoverCodeModeFromDisk',
    '-e', 'recoveryPeer', 'node', 'com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner',
  ], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000 })
  const exit = once(device, 'close')
  let ticket
  let passed = false
  for await (const line of createInterface({ input: device.stdout })) {
    const part = /^RECOVERY (ticket\.json|(?:main|(?:doc|task)-\d+)\.jsonl) ([a-zA-Z0-9+/=]+)$/.exec(line)
    if (!part) {
      if (line.includes('OK (1 test)')) passed = true
      if (/Error in |Exception:/.test(line)) console.error(line.slice(0, 200))
      continue
    }
    const content = Buffer.from(part[2], 'base64')
    if (part[1] === 'ticket.json') ticket = JSON.parse(content)
    else await writeFile(join(directory, part[1]), content, { flag: 'wx' })
  }
  assert.equal((await exit)[0], 0)
  assert.ok(passed && ticket, 'Missing Android recovery result')
  assert.equal((await observe(directory, ticket)).status, 'placed')
  const result = await resume(directory, ticket, 5)
  assert.deepEqual(result, {
    status: 'done', delivery: 'delivered', reason: 'signal', product: 42,
    answer: '47', sameSubmission: true, duplicateCalls: 0, products: 0, next: '84',
  })
  assert.equal((await observe(directory, ticket)).status, 'done')
  console.log('Android → Node.js JSONL recovery passed. Resumed 42 + 5 = 47, next result 84, no repeated multiplication.')
} finally {
  await rm(directory, { recursive: true })
}
