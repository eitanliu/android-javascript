import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runtimeVersion } from '../protocol.mjs'
import { extractSources, referenceVersion, syncSources } from '../sources.mjs'

async function workspace(t) {
  const folder = await mkdtemp(join(tmpdir(), 'node-compat-sources-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

// 确认文档、测试执行器及工程实际使用同一补丁版本，类型声明对应相同主版本。
test('referenceVersionMatchesProjectAndTypes', async () => {
  const config = await readFile(new URL('../../../gradle/libs.versions.toml', import.meta.url), 'utf8')
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.equal(referenceVersion, 'v' + config.match(/^nodejs\s*=\s*"([^"]+)"/m)[1])
  assert.equal(referenceVersion, runtimeVersion)
  const major = lock.packages['node_modules/@types/node'].version.split('.')[0]
  assert.equal(major, referenceVersion.slice(1).split('.')[0])
})

// 缓存缺失或内容不符时离线同步必须失败，不得回退下载、继续运行或改写原文件。
test('offlineRejectsMissingOrModifiedResources', async t => {
  const folder = await workspace(t)
  const file = join(folder, 'all.json')
  await assert.rejects(syncSources(folder, { offline: true }), /Missing offline resource/)
  await writeFile(file, '{}')
  await assert.rejects(syncSources(folder, { offline: true }), /mismatch/)
  assert.equal(await readFile(file, 'utf8'), '{}')
  await assert.rejects(syncSources(folder, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

// 小型文档夹具配合真实声明 AST，区分重载、类型接口、静态方法、实例成员及事件。
test('documentationMergesWithTypesByPublicPath', async t => {
  const docsPath = join(await workspace(t), 'all.json')
  const typesDir = fileURLToPath(new URL('../node_modules/@types/node', import.meta.url))
  const method = text => ({ textRaw: '`' + text + '`' })
  const docs = {
    modules: [{
      source: 'doc/api/fs.md', stability: 2,
      methods: [method('fs.readFile(file, callback)'), method('fs.readFile(file, callback)')],
      modules: [{
        name: 'promises_api', methods: [method('fsPromises.readFile(file)')],
        classes: [{ name: 'FileHandle', methods: [method('handle.read(options)')] }],
      }],
    }, {
      source: 'doc/api/buffer.md', stability: 2,
      classes: [{
        name: 'Buffer', classMethods: [method('Buffer.from(input)')],
        methods: [{ ...method('buf.slice()'), stability: 0 }],
        properties: [{ name: 'Type', textRaw: '`poolSize` Type: {integer}' }],
      }],
    }, {
      source: 'doc/api/events.md', stability: 2,
      classes: [{ name: 'EventEmitter', events: [{ name: 'newListener', textRaw: "Event: 'newListener'" }] }],
    }],
    globals: [{ name: 'Process', source: 'doc/api/process.md', methods: [method('process.nextTick(fn)')] }],
    miscs: [{ source: 'doc/api/globals.md', methods: [method('queueMicrotask(fn)')] }],
  }
  await writeFile(docsPath, JSON.stringify(docs))
  const { apis, modules, events } = await extractSources({ docsPath, typesDir })
  assert.equal(modules['node:fs'].stability, 2)
  const read = apis['node:fs.readFile']
  assert.deepEqual(read.syntax, ['fs.readFile(file, callback)'])
  assert.ok(read.signatures.length > 1 && read.signatures.every(value => value.includes('callback')))
  assert.deepEqual(read.sources, ['@types/node/fs.d.ts', 'doc/api/fs.md'])
  assert.deepEqual(apis['node:fs/promises.readFile'].syntax, apis['node:fs.promises.readFile'].syntax)
  assert.equal(apis['node:fs.promises.readFile'].stability, 2)
  assert.ok(apis['node:fs/promises.FileHandle.prototype.read'].signatures.length > 1)
  assert.equal(apis['node:buffer.Buffer.poolSize'].type, 'number')
  assert.equal(apis['node:buffer.Buffer.from'].stability, 2)
  assert.equal(apis['node:buffer.Buffer.prototype.slice'].stability, 0)
  assert.ok(apis['node:events.EventEmitter.prototype.on'].signatures.length)
  assert.equal(events['node:events.EventEmitter.event.newListener'].kind, 'event')
  assert.ok(apis['node:process.nextTick'].signatures.length)
  assert.ok(apis['global.queueMicrotask'].signatures.length)
  assert.equal(apis['node:path.ParsedPath'], undefined)
  assert.equal(apis['global.require'], undefined)
})
