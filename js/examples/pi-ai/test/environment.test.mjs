import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { commandOutput, environment, imageLifetime } from './environment.mjs'

// 官方 Environment 的 argv 示例只访问本次创建的空仓库，再验证 cleanup 中止正在运行的命令。
test('durableExecutionEnvironment', { timeout: 15000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'durable-git-'))
  try {
    execFileSync('git', ['init', '--quiet'], { cwd, env: { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' } })
    await writeFile(join(cwd, 'sample.txt'), 'example')
    assert.deepEqual(await environment(cwd), {
      exit: 137, database: 'IndexedDB is not available', listFiles: 'undefined',
      git: { code: 0, stdout: '? sample.txt\0', stderr: '' },
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

// 脚本产生跨块的 UTF-8、包含零的二进制和五十万字节的连续输出。
test('durableCommandOutput', { timeout: 15000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'durable-output-'))
  try {
    assert.deepEqual(await commandOutput(cwd), { text: '😀', bytes: [102, 128, 0, 111], size: 500000, uniform: true })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

// 真实处理器空闲释放后可以再次处理图片，长时间的空闲计时不会阻止退出。
test('durableImageLifetime', { timeout: 10000 }, async () => {
  assert.equal(await imageLifetime(), 2)
})
