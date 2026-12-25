import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { device, native, report, root } from '../test/examples/peer.mjs'

const { values } = parseArgs({
  options: { source: { type: 'string' }, device: { type: 'string' }, only: { type: 'string' } },
})
assert.ok(values.source, 'Specify --source pointing to packages/durable at v1.11.0')
const directory = resolve(values.source, 'test')
const destination = join(report, values.only ? 'verification-selected' : 'verification')
// 独立进程恢复、源码依赖图和编译期类型另验。两组指定供应商的付费缓存请求不在离线任务内。
const separate = new Set([
  'codemode-park-kill', 'storage-runtime-boundary', 'spec-usage', 'tool-args-typebox', 'types',
  'provider-session-cache-e2e', 'system-order-cache-e2e',
])
const workers = new Map([
  ['images-thread', 'image-thread-id-worker.ts'],
  ['images-pi-images', 'image-counting-worker.ts'],
])
const fixtures = ['delete-buffer.ts', 'utf8-byte-length-without-buffer.ts']
const helpers = [
  'chat-support.ts', 'codemode-park-support.ts', 'harness-support.ts', 'live-support.ts', 'pending.ts',
  'session-support.ts', 'store-storage-support.ts', 'task-support.ts', 'image-fixtures.ts', 'image-processors.ts',
  '../../chord/test/sqlite/helpers.ts',
  'tools-images-support.ts', 'sqlite-commit-support.ts', ...workers.values(), ...fixtures.map(file => 'fixtures/' + file),
]

// 只接收固定版本的测试和辅助脚本。需要 fork 和 IPC 的进程中断在独立进程测试里运行。
async function suites() {
  const manifest = JSON.parse(await readFile(join(root, 'node_modules/@earendil-works/pi-durable/package.json'), 'utf8'))
  assert.equal(manifest.version, '1.11.0')
  const files = (await readdir(directory)).filter(file =>
    file.endsWith('.test.ts') && !separate.has(file.slice(0, -8)))
  const hash = createHash('sha256')
  for (const file of [...files, ...helpers].sort()) {
    hash.update(file + '\0').update(await readFile(join(directory, file))).update('\0')
  }
  assert.equal(hash.digest('hex'), '02d8d23c4c5b79a1f537c1dbfba913f81ab8bfa2606083e2ce1c6fe9ef5b8086')
  const names = files.sort().map(file => file.slice(0, -8))
  if (!values.only) return names
  const selected = values.only.split(',')
  for (const name of selected) assert.ok(names.includes(name), 'Unknown suite ' + name)
  return selected
}

// 仅转译测试及其断言依赖。SDK 文件仍交给两端的 npm 加载器，保留包目录、模块缓存和 WASM 读取路径。
async function compile(key, android, worker = false) {
  const entry = './' + (worker ? workers.get(key) : key + '.test.ts')
  const test = await build({
    stdin: {
      contents: worker ? `import '${entry}'` : `import { runTests } from 'vitest'; import '${entry}'; await runTests()`,
      resolveDir: directory,
    },
    bundle: true, write: false, ignoreAnnotations: true, format: 'esm', platform: 'node',
    target: 'es2023', minifyWhitespace: true, legalComments: 'none',
    banner: { js: "import { createRequire as loadCjs } from 'node:module'; const require = loadCjs(import.meta.url);" },
    nodePaths: [join(import.meta.dirname, 'node_modules')],
    plugins: [{
      name: 'published-entries',
      setup(builder) {
        builder.onResolve({ filter: /^(?:vitest|\.\.\/\.\.\/\.\.\/vitest\.support-hooks\.ts)$/ }, () => ({
          path: join(import.meta.dirname, 'runner.mjs'),
        }))
        builder.onResolve({ filter: /^\.\.\/src\// }, ({ path }) => ({
          path: path.replace('../src/', './node_modules/@earendil-works/pi-durable/dist/').replace(/\.ts$/, '.js'),
          external: true,
        }))
        builder.onResolve({ filter: /^\.\.\/\.\.\/src\/sqlite\/node\.ts$/ }, () => ({
          path: '@earendil-works/chord/sqlite/node', external: true,
        }))
        builder.onResolve({ filter: /^(@earendil-works|@silvia-odwyer)\// }, ({ path }) => ({ path, external: true }))
        builder.onResolve({ filter: /^diff$/ }, () => ({ path: 'diff', external: true }))
        builder.onResolve({ filter: /^fake-indexeddb$/ }, () => ({
          path: fileURLToPath(import.meta.resolve('fake-indexeddb')),
        }))
        // Vitest 等待清理钩子。显式保留可等待边界，便于系统端转换其中的同步删除。
        builder.onLoad({ filter: /env-node-(?:list-race|spill)\.test\.ts$/ }, async ({ path }) => ({
          loader: 'ts',
          contents: (await readFile(path, 'utf8')).replace('afterEach(() =>', 'afterEach(async () =>'),
        }))
        // Worker 和独立进程的文件 URL 也须指向转译后的入口。
        builder.onLoad({ filter: /(?:images-thread|images-pi-images|tools-images|env-truncate)\.test\.ts$/ }, async ({ path }) => ({
          loader: 'ts',
          contents: (await readFile(path, 'utf8'))
            .replaceAll('"--conditions=source"', '"--conditions=node"')
            .replaceAll(/new URL\("\.\/image-(?:thread-id|counting)-worker\.ts"/g, 'new URL("./image-worker.mjs"')
            .replaceAll('new URL("../src/tools/image-processor.ts"', 'new URL("./node_modules/@earendil-works/pi-durable/dist/tools/image-processor.js"'),
        }))
        if (android) {
          builder.onResolve({ filter: /^node:(v8|vm)$/ }, () => ({ path: join(import.meta.dirname, 'engine-probes.mjs') }))
        }
      },
    }],
  })
  const job = { key, args: [], body: test.outputFiles[0].text }
  if (!worker && workers.has(key)) job.worker = (await compile(key, android, true)).body
  if (!android && key === 'env-truncate') {
    job.fixtures = {}
    for (const file of fixtures) {
      const source = await readFile(join(directory, 'fixtures', file), 'utf8')
      job.fixtures[file] = source.replace('../../src/truncate.ts', '../node_modules/@earendil-works/pi-durable/dist/truncate.js')
    }
  }
  if (key === 'codemode-imports') job.exclude = 'quickjs-wasi'
  return job
}

function results(key, output) {
  if (output.failure) throw Error(key + ' ' + output.failure)
  const rows = output.log.at(-1)?.[0]?.results
  assert.ok(rows?.length, 'No tests registered for ' + key)
  return rows
}

const summary = { files: 0, cases: 0, node: {}, android: {}, bothPassed: 0, incomplete: [] }
const exceptions = []
function count(side, key, rows) {
  const counts = summary[side]
  for (const item of rows) {
    counts[item.status] = (counts[item.status] ?? 0) + 1
    if (item.status !== 'passed') {
      const detail = item.actual ?? item.error?.split('\n')[0]
      exceptions.push({ side, key, status: item.status, name: item.name, detail })
      console.log(side, key, item.status, item.name, detail ?? '')
      if (item.status === 'failed') process.exitCode = 1
    }
  }
}

const selected = await suites()
await mkdir(destination, { recursive: true })
for (const key of selected) {
  const path = join(destination, key + '.json')
  await rm(path, { force: true })
  try {
    const node = results(key, await native(await compile(key, false)))
    const record = { node }
    count('node', key, node)
    if (values.device) {
      const output = await device(values.device, [await compile(key, true)])
      const android = results(key, output[key])
      assert.deepEqual(android.map(item => item.name), node.map(item => item.name))
      count('android', key, android)
      record.android = android
      summary.bothPassed += android.filter((item, i) => item.status === 'passed' && node[i].status === 'passed').length
    }
    await writeFile(path, JSON.stringify(record, null, 2))
    summary.files++
    summary.cases += node.length
    console.log(key, node.length)
  } catch (error) {
    process.exitCode = 1
    summary.incomplete.push(key)
    console.error(key, error.stderr || error.message)
  }
}
await writeFile(destination + '.json', JSON.stringify({ summary, exceptions }, null, 2))
console.log(JSON.stringify(summary))
