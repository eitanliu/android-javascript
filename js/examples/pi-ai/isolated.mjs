import { Worker } from 'node:worker_threads'
import { RemoteCodemodeSandbox } from '@earendil-works/pi-codemode/portable'
import { calculation, durableDemo } from './durable.mjs'

// 使用内置的远端沙箱协议，传输只经过本地 Worker。工具由父端 Harness 执行，VM 在子端创建。
export async function withWorkerSandbox(run) {
  const workers = new Set()
  async function execute(request, exchange) {
    const worker = new Worker(new URL('./codemode-worker.mjs', import.meta.url), { workerData: request })
    workers.add(worker)
    try {
      await new Promise((resolve, reject) => {
        worker.once('error', reject)
        worker.once('exit', code => {
          if (code === 0) resolve()
          else reject(Error('Code Mode worker exited with status ' + code))
        })
        worker.on('message', ({ id, messages }) => {
          exchange(messages).then(reply => worker.postMessage({ id, reply })).catch(reject)
        })
      })
    } finally {
      workers.delete(worker)
      await worker.terminate()
    }
  }
  const sandbox = new RemoteCodemodeSandbox({ remote: () => ({ execute }) })
  try {
    return await run(sandbox)
  } finally {
    await sandbox.close()
    await Promise.all([...workers].map(worker => worker.terminate()))
  }
}

export function isolatedDemo(code = calculation) {
  return withWorkerSandbox(sandbox => durableDemo(sandbox, code))
}
