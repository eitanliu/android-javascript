import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import sandbox from '../../../test/sandbox.cjs'
import { offline } from './offline.mjs'

const output = '../../../build/pi-ai-check'
const expected = await offline()

// 使用 APK 的实际输入，确保包含在线对话 SDK，排除测试用例。
test('piAiExample', async t => {
  execFileSync(process.execPath, ['prepare.mjs', output, 'sample'])
  const modules = JSON.parse(await readFile(join(output, 'pi-ai/project.json'), 'utf8'))
  assert.ok(Object.keys(modules).every(key => !key.startsWith('test/')))
  for (const path of ['chat.mjs', 'node_modules/openai/package.json', 'node_modules/@anthropic-ai/sdk/package.json']) {
    assert.ok(modules[path])
  }
  const run = await sandbox(modules)
  t.after(run.close)
  assert.equal(await run(`
    import { fauxProvider } from '@earendil-works/pi-ai'
    import { lookup } from './lookup.mjs'
    await lookup(fauxProvider(), 'openai', 'gpt-4o-mini')
  `, true), expected.output)
})

// 两种文件模式与 Node 发行信息开关的组合均按 npm 的 import 条件解析原始模块。
test('piAiNativeParity', async t => {
  execFileSync(process.execPath, ['prepare.mjs', output, 'test'])
  const modules = JSON.parse(await readFile(join(output, 'pi-ai/project.json'), 'utf8'))
  for (const memoryFileSystem of [false, true]) {
    for (const useNodeReleaseMetadata of [false, true]) {
      const run = await sandbox(modules, {}, { memoryFileSystem, useNodeReleaseMetadata })
      t.after(run.close)
      const actual = await run("import { offline } from './test/offline.mjs'; await offline()", true)
      assert.deepEqual(JSON.parse(actual), expected)
    }
  }
})
