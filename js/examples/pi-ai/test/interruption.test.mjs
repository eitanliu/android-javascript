import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { interruptAt } from './interruption.mjs'

for (const storage of ['sqlite', 'jsonl']) {
  // 仅终止本用例的隔离进程。第一步挂起、第二步在重放中断，第三步核对重启计数与副作用。
  test('interruptCodeMode ' + storage, { timeout: 60000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'durable-death-'))
    const file = join(root, 'session')
    const source = `
      import('./interruption.mjs').then(async ({ interruptAt }) => {
        const result = await interruptAt(...process.argv.slice(1))
        require('node:fs').writeSync(1, JSON.stringify(result))
        process.kill(process.pid, 'SIGKILL')
      })
    `
    function cut(phase) {
      const result = spawnSync(process.execPath, ['-e', source, file, storage, phase], {
        cwd: new URL('.', import.meta.url), encoding: 'utf8', timeout: 20000,
      })
      assert.equal(result.signal, 'SIGKILL', result.error?.message ?? result.stderr)
      return JSON.parse(result.stdout)
    }
    try {
      assert.deepEqual(cut('park'), { effects: ['one'] })
      assert.deepEqual(cut('replay'), { effects: ['two'], restarts: 0 })
      assert.deepEqual(await interruptAt(file, storage, 'finish'), {
        effects: ['three'], restarts: 1, output: 'one,two,three', error: false, calls: 4,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
