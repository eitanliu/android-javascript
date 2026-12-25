const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Worker, SHARE_ENV } = require('node:worker_threads')
assert.equal(SHARE_ENV, Symbol.for('nodejs.worker_threads.SHARE_ENV'))
assert.equal((await import('node:worker_threads')).SHARE_ENV, SHARE_ENV)

const keys = ['AJR_TEST_SHARE_VALUE', 'AJR_TEST_SHARE_DELETE', 'AJR_TEST_SHARE_RESULT']
const [value, remove, result] = keys
const saved = keys.map(key => process.env[key])
const children = []
const source = `
  const { parentPort, postMessageToThread, workerData: keys } = require('node:worker_threads')
  const [value, remove, result] = keys
  const env = process.env
  const report = () => parentPort.postMessage([
    env[value], Object.hasOwn(env, remove), env[result],
  ])
  process.on('workerMessage', () => { env[result] = env[value] + '-ack' })
  parentPort.on('message', command => {
    if (typeof command === 'number') {
      env[value] = 'sibling'
      postMessageToThread(command, 'update', 5000).then(report, error => parentPort.postMessage(error.code))
      return
    }
    if (command === 'edit') {
      process.env[value] = 42
      delete process.env[remove]
      Object.defineProperty(process.env, result, {
        value: false, enumerable: true, writable: true, configurable: true,
      })
    }
    if (command === 'exit') {
      process.env[value] = 'before-exit'
      delete process.env[result]
      process.exit(0)
    }
    report()
  })
  report()
`
function start(env) {
  const worker = new Worker(source, { eval: true, workerData: keys, env })
  children.push(worker)
  return worker
}
async function command(worker, text) {
  const next = once(worker, 'message')
  worker.postMessage(text)
  return (await next)[0]
}
try {
  process.env[value] = 'initial'
  process.env[remove] = 'yes'
  delete process.env[result]
  assert.throws(() => Object.defineProperty(process.env, value, { value: 1 }), {
    code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY',
  })

  // 父线程向两个共享成员传递更新，子线程更改和删除后父线程与同级线程都可见。
  const first = start(SHARE_ENV)
  assert.deepEqual(await once(first, 'message'), [['initial', true, undefined]])
  const second = start(SHARE_ENV)
  assert.deepEqual(await once(second, 'message'), [['initial', true, undefined]])
  process.env[value] = '父线程'
  assert.deepEqual(await command(first, 'read'), ['父线程', true, undefined])
  assert.deepEqual(await command(second, 'edit'), ['42', false, 'false'])
  assert.equal(process.env[value], '42')
  assert.equal(process.env[result], 'false')
  assert.equal(Object.hasOwn(process.env, remove), false)
  assert.deepEqual(await command(first, 'read'), ['42', false, 'false'])
  assert.deepEqual(await command(first, second.threadId), ['sibling', false, 'sibling-ack'])
  assert.equal(process.env[result], 'sibling-ack')
  await second.terminate()

  // 普通 Worker 只能操作启动时的私有副本；显式字典不合并父环境。
  const ordinary = start()
  assert.deepEqual(await once(ordinary, 'message'), [['sibling', false, 'sibling-ack']])
  process.env[value] = 'local'
  process.env[remove] = 'kept'
  assert.deepEqual(await command(ordinary, 'read'), ['sibling', false, 'sibling-ack'])
  await command(ordinary, 'edit')
  assert.equal(process.env[value], 'local')
  assert.equal(process.env[remove], 'kept')
  await ordinary.terminate()
  const isolated = start({ [value]: 'isolated' })
  assert.deepEqual(await once(isolated, 'message'), [['isolated', false, undefined]])
  await isolated.terminate()

  // 没有最后一条用户消息也能在退出时看到子线程已提交的写入。
  const exit = once(first, 'exit')
  first.postMessage('exit')
  assert.deepEqual(await exit, [0])
  assert.equal(process.env[value], 'before-exit')
  assert.equal(Object.hasOwn(process.env, result), false)
  assert.equal(process.env[remove], 'kept')
} finally {
  await Promise.all(children.map(child => child.terminate()))
  for (const [i, key] of keys.entries()) {
    if (saved[i] === undefined) delete process.env[key]
    else process.env[key] = saved[i]
  }
}
'ok'
