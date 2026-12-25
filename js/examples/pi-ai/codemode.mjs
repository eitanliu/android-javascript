import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { InlineCodemodeSandbox } from '@earendil-works/pi-codemode/portable'
import { calculation, durableDemo } from './durable.mjs'

// 只在请求沙箱时编译，失败后下一次可以重试。每次脚本执行仍由内置沙箱创建独立的 QuickJS VM。
let compiled
export async function createSandbox(options = {}) {
  compiled ??= readFile(createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'))
    .then(bytes => WebAssembly.compile(bytes))
    .catch(error => {
      compiled = undefined
      throw error
    })
  return new InlineCodemodeSandbox({ ...options, wasm: await compiled })
}

export async function codeModeDemo(code = calculation) {
  const sandbox = await createSandbox()
  try {
    return await durableDemo(sandbox, code)
  } finally {
    await sandbox.close()
  }
}
