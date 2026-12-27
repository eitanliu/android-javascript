import { readFileSync } from 'node:fs'

// 同一个 Worker 在两次消息之间观察父线程覆盖写入，双方分别核对同步和异步操作。
async function exchange(require, entry) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = require('node:fs/promises')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  await io.writeFile('sample.bin', Buffer.of(0, 128, 255, 10))
  const worker = new Worker(entry, { eval: true, name: 'file-peer', argv: ['sample.bin'], execArgv: [] })
  const exit = new Promise(resolve => worker.once('exit', resolve))
  try {
    assert.deepEqual(await once(worker, 'message'), ['written'])
    assert.equal(fs.readFileSync('sample.bin', 'utf8'), '子线程')
    fs.writeFileSync('sample.bin', '父')
    const response = once(worker, 'message')
    worker.postMessage('changed')
    assert.deepEqual(await response, ['appended'])
    assert.equal(await io.readFile('sample.bin', 'utf8'), '父子')
    assert.equal(await exit, 0)
    return 'ok'
  } finally {
    if (worker.threadId !== -1) await worker.terminate()
  }
}

export function workerDirectoryCases() {
  const entry = readFileSync(new URL('../../runtime/src/androidTest/assets/system-only/worker-directory.cjs', import.meta.url), 'utf8')
  const id = 'integration/worker-directory'
  const verificationTypes = {
    'node:worker_threads.Worker': 'constructor',
    'node:worker_threads.Worker.prototype.postMessage': 'call',
    'node:events.once': 'call',
    'node:fs.readFileSync': 'call',
    'node:fs.writeFileSync': 'call',
    'node:fs/promises.readFile': 'call',
    'node:fs/promises.writeFile': 'call',
    'node:fs/promises.appendFile': 'call',
  }
  const apis = Object.keys(verificationTypes)
  return [{
    id, filename: id + '.cjs', category: 'integration', mode: 'worker-files',
    modules: ['node:worker_threads', 'node:events', 'node:fs', 'node:fs/promises'],
    apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + exchange + ')(require, ' + JSON.stringify(entry) + ')',
  }]
}
