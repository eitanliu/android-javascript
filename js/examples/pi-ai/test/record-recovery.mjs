import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 每一步使用独立的原生进程。进程之间仅传递目录和任务标识，不共享模块缓存或 JS 对象。
export async function recordRecovery(snapshot) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-durable-'))
  const path = join(directory, 'main.jsonl')
  function run(action, ticket) {
    const script = `
      import { park, resume } from './recovery.mjs'
      import { observe } from './test/recovery.mjs'
      const fn = { park, resume, observe }[process.argv[1]]
      const result = await fn(process.argv[2], JSON.parse(process.argv[3]))
      process.stdout.write(JSON.stringify(result))
    `
    const args = ['--input-type=module', '-e', script, action, directory, JSON.stringify(ticket ?? null)]
    return JSON.parse(execFileSync(process.execPath, args, { cwd: new URL('../', import.meta.url), encoding: 'utf8' }))
  }
  try {
    const { ticket, ...start } = run('park')
    if (snapshot) {
      await cp(directory, join(snapshot, 'state'), { recursive: true })
      await writeFile(join(snapshot, 'ticket.json'), JSON.stringify(ticket))
    }
    await appendFile(path, '{"torn":')
    const torn = await readFile(path)
    const pending = run('observe', ticket)
    assert.deepEqual(await readFile(path), torn)
    const resumed = run('resume', ticket)
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
    for (const line of lines) assert.equal(JSON.parse(line).type, 'commit')
    const completed = run('observe', ticket)
    return { start, pending, resumed, completed }
  } finally {
    await rm(directory, { recursive: true })
  }
}
