const test = require('node:test')
const assert = require('node:assert/strict')
const sandbox = require('./sandbox.cjs')

// 一个只导出 answer() 并返回 42 的独立 WASM 模块。
const bytes = Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b', 'hex')
const name = 'node_modules/sample/answer.wasm'

// 资源在包启动前主动装入内存。同步配置函数作为默认参数使用时仍返回普通值。
test('preserveMemoryFileCalls', async t => {
  const run = await sandbox({
    'settings.mjs': `
      import fs from 'node:fs'
      export function read() { return JSON.parse(fs.readFileSync('/config.json', 'utf8')) }
      export function config(value = read()) { return value.answer }
    `,
  }, {}, {
    memoryFileSystem: true, preserveMemoryFileCalls: true, fileMounts: ['/workspace'],
    wasmFiles: { 'config.json': () => Buffer.from('{"answer":42}') },
  })
  t.after(run.close)
  assert.equal(await run(`
    await require('fs/promises').readFile('/config.json')
    const {config} = await import('./settings.mjs')
    ;[config(), config({answer: 43})]
  `, true), '[42,43]')
  await assert.rejects(run("require('fs').readFileSync('/workspace/missing')", true), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
})

// 仅解析地址或导入校验失败时，不应在会话中保留 data: 地址映射。
test('dataAddressesAreRetainedOnlyAfterValidation', async t => {
  const run = await sandbox({ 'resolver.mjs': 'export const resolve = name => import.meta.resolve(name)' })
  t.after(run.close)
  const result = await run(`
    const { resolve } = await import('./resolver.mjs')
    const data = 'data:application/json,42'
    const text = 'data:text/plain,none'
    const saved = []
    const set = Map.prototype.set
    Map.prototype.set = function (key, value) {
      if (value === data || value === text) saved.push(value)
      return set.call(this, key, value)
    }
    const errors = []
    let before, first, again
    try {
      for (const url of [data, text]) {
        if (resolve(url) !== url) throw new Error('Incorrect URL')
        try { await import(url) } catch (error) { errors.push(error.code) }
      }
      before = saved.length
      first = await import(data, { with: { type: 'json' } })
      again = await import(data, { with: { type: 'json' } })
    } finally {
      Map.prototype.set = set
    }
    ;[errors, before, saved, first.default, first === again]
  `, true)
  assert.deepEqual(JSON.parse(result), [
    ['ERR_IMPORT_ATTRIBUTE_MISSING', 'ERR_UNKNOWN_MODULE_FORMAT'], 0, ['data:application/json,42'], 42, true,
  ])
})

// 本地调度器只等待回调时，嵌套的同步读取可以挂起。原样交给同步消费者的回调仍须报错。
test('awaitedLocalInitialization', async t => {
  let reads = 0
  const run = await sandbox({}, {}, { wasmFiles: { [name]: () => { reads++; return bytes } } })
  t.after(run.close)
  const result = await run(`
    const { readFileSync } = require('node:fs')
    const steps = []
    function register(task) {
      steps.push(async () => { await task() })
    }
    let valid = false
    function initialize() {
      const source = readFileSync('/${name}')
      valid = WebAssembly.validate(source)
    }
    register(() => { initialize() })
    const before = valid
    await steps[0]()
    ;[before, valid]
  `, true)
  assert.equal(result, '[false,true]')
  await assert.rejects(run(`
    const { readFileSync } = require('node:fs')
    function consume(callback) { return callback() }
    consume(() => readFileSync('/${name}'))
  `, true), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
  assert.equal(reads, 1)
})
const modules = { 'node_modules/sample/package.json': JSON.stringify({ exports: { './answer': './answer.wasm' } }) }

// 回调与调度器可以分属不同模块。普通同步调用和同名方法不会触发 I/O，也不会被替换成异步函数。
test('storedCallbacksUseAwaitingConsumers', async t => {
  let reads = 0
  const run = await sandbox({
    'scheduler.mjs': `
      const jobs = []
      export function register(job) { jobs.push({job}) }
      export async function drain() {
        const results = []
        for (const item of jobs) results.push(await item.job())
        return results
      }
    `,
    'register.mjs': `
      import { readFileSync } from 'node:fs'
      import { register } from './scheduler.mjs'
      register(() => readFileSync('/${name}')[0])
    `,
  }, {}, { wasmFiles: { [name]: () => { reads++; return bytes } } })
  t.after(run.close)
  const setup = await run(`
    import './register.mjs'
    const { readFileSync } = require('node:fs')
    let count = 0
    const fn = () => { count++; return readFileSync('/${name}')[0] }
    globalThis.pending = [fn]
    const plain = { then(callback) { return callback() } }
    const errors = []
    try { plain.then(fn) } catch (error) { errors.push(error.code) }
    try { pending[0]() } catch (error) { errors.push(error.code) }
    ;[pending[0] === fn, count, errors]
  `, true)
  assert.equal(setup, '[true,2,["ERR_SYNC_CALL_UNSUPPORTED","ERR_SYNC_CALL_UNSUPPORTED"]]')
  assert.equal(reads, 0)
  assert.equal(await run('await pending[0]()', true), '0')
  assert.equal(reads, 1)
  assert.equal(await run("import { drain } from './scheduler.mjs'; await drain()", true), '[0]')
  assert.equal(reads, 2)
  assert.equal(await run(`
    const read = require('fs').readFileSync
    const readers = [read]
    const bytes = await readers[0]('/${name}')
    const fromPromise = await Promise.resolve('/${name}').then(read)
    ;[bytes[0], fromPromise[0]]
  `, true), '[0,0]')
  assert.equal(reads, 4)
})

// 回调登记下一层回调时，每层只生成一份可等待实现，闭包中的读取和副作用各执行一次。
test('nestedCallbackQueue', async t => {
  let reads = 0
  const run = await sandbox({}, {}, { wasmFiles: { [name]: () => { reads++; return bytes } } })
  t.after(run.close)
  const depth = 28
  const register = Array.from({ length: depth }, (_, index) =>
    `queue.push(() => { order.push(${index} + read('/${name}')[0])\n`).join('')
  const result = await run(`
    const { readFileSync: read } = require('node:fs')
    const queue = [], order = []
    ${register}${'})\n'.repeat(depth)}
    while (queue.length) await queue.shift()()
    order
  `, true)
  assert.deepEqual(JSON.parse(result), Array.from({ length: depth }, (_, i) => i))
  assert.equal(reads, depth)
})

for (const memoryFileSystem of [false, true]) {
  // 查找路径不读取二进制。首次并发读取合并为一次传输，读取结果之间不共享可写数据。
  test('lazyWasmAssets memory=' + memoryFileSystem, async t => {
    let reads = 0
    const run = await sandbox(modules, {}, { memoryFileSystem, wasmFiles: { [name]: () => { reads++; return bytes } } })
    t.after(run.close)
    assert.equal(await run("require.resolve('sample/answer')", true), '/' + name)
    assert.equal(reads, 0)
    const result = await run(`
      import { readFile } from 'node:fs/promises'
      import { createRequire } from 'node:module'
      const file = createRequire(import.meta.url).resolve('sample/answer')
      const [first, second] = await Promise.all([readFile(file), readFile(new URL(import.meta.resolve('sample/answer')))])
      first[0] = 1
      ;[second[0], WebAssembly.validate(second), Buffer.isBuffer(second)]
    `, true)
    assert.equal(result, '[0,true,true]')
    assert.equal(reads, 1)
    assert.equal(await run(`
      const [a, b] = await Promise.all([import('sample/answer'), import('sample/answer')])
      ;[a === b, a.answer()]
    `, true), '[true,42]')
    assert.equal(reads, memoryFileSystem ? 1 : 2)
    assert.equal(await run("require('node:fs').readFileSync(require.resolve('sample/answer'),'hex')", true), bytes.toString('hex'))
  })

  // 首次读取失败不会缓存无效内容。重试同步读取必须得到普通 Buffer。
  test('retryWasmAsset memory=' + memoryFileSystem, async t => {
    let reads = 0
    const run = await sandbox(modules, {}, { memoryFileSystem, wasmFiles: {
      [name]() {
        if (++reads === 1) throw Error('temporary failure')
        return bytes
      },
    } })
    t.after(run.close)
    await assert.rejects(run("await import('sample/answer')", true), /temporary failure/)
    assert.equal(await run(`
      const { readFileSync } = require('node:fs')
      const result = readFileSync(require.resolve('sample/answer'))
      new WebAssembly.Instance(new WebAssembly.Module(result)).exports.answer()
    `, true), '42')
    assert.equal(reads, 2)
  })

  // 链接、回调和同步读取遵守同一项目边界。已取消的异步读取不能触发二进制传输。
  test('readWasmLinks memory=' + memoryFileSystem, async t => {
    let reads = 0
    const run = await sandbox(modules, {}, {
      memoryFileSystem, moduleLinks: { 'link.wasm': name },
      wasmFiles: { [name]: () => { reads++; return bytes } },
    })
    t.after(run.close)
    assert.equal(await run("require.resolve('./link.wasm')", true), '/' + name)
    assert.equal(await run(`
      const fs = require('node:fs')
      await fs.promises.readFile('link.wasm', { signal: AbortSignal.abort('skip') })
        .catch(error => [error.name, error.code, error.cause])
    `, true), '["AbortError","ABORT_ERR","skip"]')
    await assert.rejects(run("require('fs').readFile('link.wasm','bad-encoding',()=>{})", true), { code: 'ERR_INVALID_ARG_VALUE' })
    assert.equal(reads, 0)
    assert.equal(await run(`
      const fs = require('node:fs')
      const result = await new Promise((resolve, reject) => {
        fs.readFile(Buffer.from('link.wasm'), 'hex', (error, data) => error ? reject(error) : resolve(data))
      })
      result
    `, true), bytes.toString('hex'))
    assert.equal(reads, 1)
    assert.equal(await run(`
      const { readFileSync } = require('node:fs')
      readFileSync('link.wasm', { signal: AbortSignal.abort() }).length
    `, true), String(bytes.length))
    assert.equal(reads, memoryFileSystem ? 1 : 2)
  })
}

// 内存卷允许在首次读取前覆盖文件，删除后不能从项目模块表重新恢复原始内容。
test('replaceWasmInMemory', async t => {
  let reads = 0
  const run = await sandbox(modules, {}, {
    memoryFileSystem: true, wasmFiles: { [name]: () => { reads++; return bytes } },
  })
  t.after(run.close)
  assert.equal(await run(`
    const fs = require('node:fs')
    const file = require.resolve('sample/answer')
    fs.writeFileSync(file, 'replacement')
    const content = fs.readFileSync(file, 'utf8')
    fs.unlinkSync(file)
    ;[content, await fs.promises.readFile(file).catch(error => error.code)]
  `, true), '["replacement","ENOENT"]')
  assert.equal(reads, 0)
})
