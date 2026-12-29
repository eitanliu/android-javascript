const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker } = require('node:worker_threads')

// 未授予主线程检查权限。主线程、普通子线程和内部加载器分别验证各自的公开错误。
for (const name of ['node:inspector', 'node:inspector/promises']) {
  const root = new (require(name).Session)()
  assert.throws(() => root.connectToMainThread(), { code: 'ERR_INSPECTOR_NOT_WORKER' })
}
const worker = new Worker(`
  const { parentPort } = require('node:worker_threads')
  const outcomes = []
  for (const name of ['node:inspector', 'node:inspector/promises']) {
    const session = new (require(name).Session)()
    try {
      session.connectToMainThread()
      outcomes.push('unexpected grant')
    } catch (error) {
      outcomes.push(error.code)
    } finally {
      session.disconnect()
    }
    session.connect()
    try {
      session.connectToMainThread()
    } catch (error) {
      outcomes.push(error.code)
    } finally {
      session.disconnect()
    }
  }
  const local = new (require('node:inspector').Session)()
  local.connect()
  local.post('Runtime.evaluate', { expression: '20 + 22' }, (error, result) => {
    outcomes.push(error?.code ?? result.result.value)
  })
  local.disconnect()
  parentPort.postMessage(outcomes)
`, { eval: true })
const exited = once(worker, 'exit')
try {
  const [outcomes] = await once(worker, 'message')
  assert.deepEqual(outcomes, [
    'ERR_ACCESS_DENIED', 'ERR_INSPECTOR_ALREADY_CONNECTED',
    'ERR_ACCESS_DENIED', 'ERR_INSPECTOR_ALREADY_CONNECTED', 42,
  ])
  assert.deepEqual(await exited, [0])
} finally {
  await worker.terminate()
}

const source = `
  import { Session } from 'node:inspector/promises'
  let code
  export function initialize() {
    const session = new Session()
    try {
      session.connectToMainThread()
    } catch (error) {
      code = error.code
    } finally {
      session.disconnect()
    }
  }
  export function resolve(name, context, next) {
    if (name === 'loader:permission') return { url: name, format: 'module', shortCircuit: true }
    return next(name, context)
  }
  export function load(url, context, next) {
    if (url !== 'loader:permission') return next(url, context)
    return { format: 'module', source: 'export default ' + JSON.stringify(code), shortCircuit: true }
  }
`
require('node:module').register('data:text/javascript,' + encodeURIComponent(source))
assert.equal((await import('loader:permission')).default, 'ERR_ACCESS_DENIED')
'ok'
