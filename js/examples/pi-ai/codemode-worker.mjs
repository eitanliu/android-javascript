import { parentPort, workerData } from 'node:worker_threads'
import { loadQuickJSWasm, serveCodemodeRemote } from '@earendil-works/pi-codemode'

// 每次交换有独立编号，允许多个工具结果按不同顺序返回。引擎对象只在 Worker 内创建和使用。
const pending = new Map()
let sequence = 0
parentPort.on('message', ({ id, reply }) => {
  const resolve = pending.get(id)
  pending.delete(id)
  resolve(reply)
})
function exchange(messages) {
  const id = ++sequence
  return new Promise(resolve => {
    pending.set(id, resolve)
    parentPort.postMessage({ id, messages })
  })
}
try {
  await serveCodemodeRemote(workerData, exchange, { wasm: await loadQuickJSWasm() })
} finally {
  parentPort.close()
}
