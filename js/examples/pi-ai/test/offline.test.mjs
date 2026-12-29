import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import sandbox from '../../../test/sandbox.cjs'
import { offline } from './offline.mjs'

const output = '../../../build/pi-ai-check'
const expected = await offline()

async function project(profile) {
  execFileSync(process.execPath, ['prepare.mjs', output, profile])
  const dir = join(output, 'pi-ai')
  const entries = await readdir(dir, { recursive: true })
  const modules = Object.create(null)
  const wasmFiles = Object.create(null)
  assert.ok(!entries.includes('project.json'))
  for (const entry of entries) {
    if (!/\.(?:c?js|mjs|json|map|wasm)$/.test(entry)) continue
    const key = entry.split(sep).join('/')
    const bytes = await readFile(join(dir, entry))
    assert.ok(bytes.equals(await readFile(entry)), 'Asset differs from ' + key)
    if (entry.endsWith('.wasm')) wasmFiles[key] = () => bytes
    else modules[key] = bytes.toString()
  }
  const wasm = ['node_modules/quickjs-wasi/quickjs.wasm']
  if (profile === 'test') {
    wasm.push('node_modules/@earendil-works/pi-images/pi-images.wasm', 'node_modules/@silvia-odwyer/photon/photon_rs_bg.wasm')
  }
  assert.deepEqual(Object.keys(wasmFiles).sort(), wasm.sort())
  const notices = await readFile(join(dir, 'NOTICE.txt'), 'utf8')
  for (const name of ['pi-durable', 'pi-codemode', 'quickjs-wasi', 'QuickJS-NG']) assert.ok(notices.includes(name))
  return { modules, wasmFiles }
}

// 使用 APK 的实际输入，确保包含在线对话 SDK，排除测试用例。
test('piAiExample', async t => {
  const { modules, wasmFiles } = await project('sample')
  assert.ok(Object.keys(modules).every(key => !key.startsWith('test/')))
  for (const path of ['chat.mjs', 'node_modules/openai/package.json', 'node_modules/@anthropic-ai/sdk/package.json']) {
    assert.ok(modules[path])
  }
  const run = await sandbox(modules, {}, { wasmFiles })
  t.after(run.close)
  assert.equal(await run(`
    import { fauxProvider } from '@earendil-works/pi-ai'
    import { lookup } from './lookup.mjs'
    await lookup(fauxProvider(), 'openai', 'gpt-4o-mini')
  `, true), expected.output)
  const actual = await run(`
    import { codeModeDemo, createSandbox } from './codemode.mjs'
    await codeModeDemo('text(await tools.multiply({ a: 8, b: 9 }))', await createSandbox())
  `, true)
  assert.equal(JSON.parse(actual).answer, '72')
})

// 两种文件模式与 Node 发行信息开关的组合均按 npm 的 import 条件解析原始模块。
test('piAiNativeParity', async t => {
  const { modules, wasmFiles } = await project('test')
  const durable = JSON.parse(await readFile(join(output, 'pi-fixtures/durable.json')))
  const recovery = JSON.parse(await readFile(join(output, 'pi-fixtures/recovery.json')))
  for (const memoryFileSystem of [false, true]) {
    for (const useNodeReleaseMetadata of [false, true]) {
      const run = await sandbox(modules, {}, { memoryFileSystem, useNodeReleaseMetadata, wasmFiles })
      t.after(run.close)
      const actual = await run("import { offline } from './test/offline.mjs'; await offline()", true)
      assert.deepEqual(JSON.parse(actual), expected)
      const result = await run("import { durableFixtures } from './test/durable.mjs'; await durableFixtures()", true)
      assert.deepEqual(JSON.parse(result), durable)
      if (memoryFileSystem) {
        const log = await run("import { reopenInMemory } from './test/recovery.mjs'; await reopenInMemory()", true)
        assert.deepEqual(JSON.parse(log), recovery)
      }
    }
  }
})
