const assert = require('node:assert/strict')
const { Worker } = require('node:worker_threads')

// data: 入口是 ESM。导入内置模块和嵌套 data: 模块，无需磁盘或网络。
const code = [
  "import { parentPort, workerData, isMainThread } from 'node:worker_threads'",
  "import { basename } from 'node:path'",
  "import payload from 'data:application/json;base64,eyJ2YWx1ZSI6NDB9' with { type: 'json' }",
  "const copy = await import('data:application/json;base64,eyJ2YWx1ZSI6NDB9', { with: { type: 'json' } })",
  "if (payload !== copy.default || payload.value !== workerData) throw Error('JSON import mismatch')",
  "const { default: increment } = await import('data:text/javascript,export%20default%202')",
  "await new Promise(resolve => parentPort.once('message', resolve))",
  "const value = await Promise.resolve(workerData + increment)",
  "parentPort.postMessage({ label: basename('/样本/入口'), value, isMainThread, args: process.argv.slice(1),",
  "  url: import.meta.url, main: import.meta.main, keys: Object.keys(import.meta).sort(), path: import.meta.resolve('path') })",
].join('\n')

async function run(url, handshake = false) {
  const worker = new Worker(url, { workerData: 40, argv: ['one', 'two'] })
  const events = []
  try {
    // 原生上线通知和用户消息分属不同通道。父端确认上线后，才让正常入口发回结果。
    worker.once('online', () => {
      events.push('online')
      if (handshake) worker.postMessage('ready')
    })
    worker.on('message', message => events.push(message))
    worker.once('error', error => events.push([error.name, error.code]))
    const status = await new Promise(resolve => worker.once('exit', resolve))
    return [status, events]
  } finally {
    await worker.terminate()
  }
}

for (const url of [
  new URL('data:text/javascript;charset=utf-8,' + encodeURIComponent(code)),
  new URL('data:application/javascript;base64,' + Buffer.from(code).toString('base64')),
]) {
  assert.deepEqual(await run(url, true), [0, ['online', {
    label: '入口', value: 42, isMainThread: false, args: ['one', 'two'],
    url: url.href, main: true, keys: ['main', 'resolve', 'url'], path: 'node:path',
  }]])
}

// 非 JS 类型和相对导入在子线程内失败，字符串形式的 URL 与 eval 参数冲突则在构造时拒绝。
for (const [name, type, code] of [
  ['data:text/plain,42', 'RangeError', 'ERR_UNKNOWN_MODULE_FORMAT'],
  ['data:application/json,%7B%7D', 'TypeError', 'ERR_IMPORT_ATTRIBUTE_MISSING'],
  ["data:text/javascript,import%20'./relative.mjs'", 'TypeError', 'ERR_UNSUPPORTED_RESOLVE_REQUEST'],
]) {
  assert.deepEqual(await run(new URL(name)), [1, ['online', [type, code]]])
}
assert.throws(() => new Worker('data:text/javascript,42'), { name: 'TypeError', code: 'ERR_WORKER_PATH' })
assert.throws(() => new Worker(new URL('data:text/javascript,42'), { eval: true }), { code: 'ERR_INVALID_ARG_VALUE' })
'ok'
