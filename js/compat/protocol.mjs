import { posix } from 'node:path'

export const runtimeVersion = 'v24.24.0'
export const statuses = new Set(['pass', 'fail', 'skip', 'timeout', 'crash', 'error'])

// 两端只接受已核验的 Inspector 开关。资源注册不随协议事件自动开启。
export const inspectorEventFlags = Object.freeze(['--experimental-network-inspection', '--experimental-storage-inspection'])
export const inspectorResourceFlag = '--experimental-inspector-network-resource'
export const streamIteratorFlag = '--experimental-stream-iter'
export const vmModulesFlag = '--experimental-vm-modules'
export const testModuleMocksFlag = '--experimental-test-module-mocks'
export const eventSourceFlag = '--experimental-eventsource'
export const webStorageFlag = '--experimental-webstorage'
const inspectorFlags = [...inspectorEventFlags, inspectorResourceFlag]

export function eventFlags(test) {
  return Array.isArray(test.flags) ? inspectorFlags.filter(flag => test.flags.includes(flag)) : []
}

// 与通过脚本登记的检查器事件区分。流迭代行为在会话创建时确定。
export function streamIteratorEnabled(test) {
  return Array.isArray(test.flags) && test.flags.includes(streamIteratorFlag)
}

// 同一条用例在各端使用相同 ID 和源码。测试文件及附件只写入该用例的临时目录。
export function validateCases(tests) {
  const ids = new Set()
  for (const test of tests) {
    if (!test.id || typeof test.id !== 'string' || ids.has(test.id)) throw Error('Invalid or duplicate test id: ' + test.id)
    ids.add(test.id)
    if (typeof test.source !== 'string' || !test.source.trim()) throw Error('Missing source: ' + test.id)
    if (test.expectedExit !== undefined && !Number.isSafeInteger(test.expectedExit)) throw Error('Invalid exit code: ' + test.id)
    if (!Number.isSafeInteger(test.timeoutMs ?? 15000) || (test.timeoutMs ?? 15000) <= 0) throw Error('Invalid timeout: ' + test.id)
    const paths = new Set()
    for (const path of [test.filename, ...(test.fixtures ?? []).map(item => item.path)]) {
      if (!path || typeof path !== 'string' || path.includes('\\') || path.includes('\0') || path.includes(':') ||
          posix.isAbsolute(path) || path.split('/').some(p => !p || p === '.' || p === '..') || paths.has(path)) {
        throw Error('Invalid test path: ' + path)
      }
      paths.add(path)
    }
    if (test.args?.some(arg => typeof arg !== 'string') || Object.values(test.env ?? {}).some(v => typeof v !== 'string')) {
      throw Error('Expected string arguments and environment: ' + test.id)
    }
  }
}

export function unavailable(test, metadata, status, message) {
  return {
    id: test.id, status, stdout: '', stderr: '', exitCode: null, durationMs: 0,
    ...metadata, error: { name: 'RunnerError', message },
  }
}

// 适配器负责隔离会话和释放进程资源。可选的 executeBatch 只减少传输，不合并执行上下文。
export async function executeSuite(adapter, tests) {
  validateCases(tests)
  try {
    await adapter.initialize()
    const results = []
    if (adapter.executeBatch) results.push(...await adapter.executeBatch(tests))
    else {
      for (const test of tests) {
        try {
          results.push(await adapter.execute(test))
        } finally {
          await adapter.reset()
        }
      }
    }
    if (results.length !== tests.length) throw Error(adapter.name + ' returned an incomplete batch')
    for (const [index, result] of results.entries()) {
      if (result.id !== tests[index].id || !statuses.has(result.status)) {
        throw Error(adapter.name + ' returned an invalid result for ' + tests[index].id)
      }
    }
    return results
  } finally {
    await adapter.dispose()
  }
}
