import { CodemodeSandbox, InlineCodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode'
import { calculation, durableDemo } from './durable.mjs'

// 官方加载器按路径复用编译结果。每次执行仍由内置沙箱创建独立的 QuickJS VM。
export async function createSandbox(options = {}) {
  return new InlineCodemodeSandbox({ ...options, wasm: await loadQuickJSWasm() })
}

export async function codeModeDemo(code = calculation, sandbox = new CodemodeSandbox(), directory) {
  try {
    return await durableDemo(sandbox, code, directory)
  } finally {
    await sandbox.close()
  }
}
