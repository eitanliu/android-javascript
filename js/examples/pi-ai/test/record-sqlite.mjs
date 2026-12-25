import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectSqlite, resumeSqlite, startSqlite } from './sqlite-recovery.mjs'

const script = fileURLToPath(import.meta.url)

// 同一份数据库交给四个原生进程。只把文件和任务标识带到下一步，不传计算结果。
export async function recordSqlite(snapshot) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-sqlite-'))
  const file = join(directory, 'session.sqlite')
  function run(action, ticket) {
    return JSON.parse(execFileSync(process.execPath, [script, action, file, JSON.stringify(ticket ?? null)], {
      encoding: 'utf8', timeout: 30000,
    }))
  }
  try {
    const { ticket, ...start } = run('park')
    if (snapshot) {
      await mkdir(snapshot, { recursive: true })
      await copyFile(file, join(snapshot, 'session.sqlite'))
      await writeFile(join(snapshot, 'ticket.json'), JSON.stringify(ticket))
    }
    const pending = run('inspect', ticket)
    const resumed = run('resume', ticket)
    const completed = run('inspect', ticket)
    return { start, pending, resumed, completed }
  } finally {
    await rm(directory, { recursive: true })
  }
}

if (process.argv[1] === script) {
  const [, , action, file, data] = process.argv
  const fn = { park: startSqlite, inspect: inspectSqlite, resume: resumeSqlite }[action]
  process.stdout.write(JSON.stringify(await fn(file, JSON.parse(data))))
}
