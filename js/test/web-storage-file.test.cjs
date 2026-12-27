const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { test } = require('node:test')
const vm = require('node:vm')

const bootstrap = fs.readFileSync(path.join(__dirname, '../../build/javascript-test/javascript/runtime/bootstrap.js'), 'utf8')

function packet(entries) {
  const blocks = []
  for (const [name, value] of entries) {
    const header = Buffer.alloc(8)
    header.writeInt32BE(name.length * 2)
    header.writeInt32BE(value === null ? -1 : value.length * 2, 4)
    blocks.push(header, Buffer.from(name, 'utf16le'))
    if (value !== null) blocks.push(Buffer.from(value, 'utf16le'))
  }
  return Buffer.concat(blocks)
}

// 使用实际打包入口。端口按预期顺序交付定时器与读写回执，不依赖墙钟延时或宿主文件。
async function session() {
  const timers = []
  const steps = []
  let block
  const port = {
    postMessage(data) {
      if (typeof data !== 'string') {
        block = Buffer.from(data)
        return
      }
      const { id, method, args } = JSON.parse(data)
      const reply = response => port.onmessage({ data: JSON.stringify({ id, ...response }) })
      if (method === 'random') {
        queueMicrotask(() => reply({ result: randomBytes(args[0]).toString('base64') }))
        return
      }
      if (method === 'delay') {
        timers.push(() => reply({}))
        return
      }
      assert.equal(method, 'localStorage')
      const step = steps.shift()
      assert.ok(step, 'Unexpected ' + args[0])
      const loading = args[0] === 'load'
      assert.deepEqual(args, step.load ? ['load'] : ['commit', !!step.clear])
      assert.deepEqual(block, step.commit?.length ? packet(step.commit) : undefined)
      block = undefined
      if (step.fire) timers.shift()()
      queueMicrotask(() => {
        if (step.error) return reply({ error: step.error, code: 'ERR_INVALID_STATE' })
        const bytes = loading && step.load.length ? packet(step.load) : null
        if (bytes) port.onmessage({ data: Bytes.from(bytes).buffer })
        reply({ result: {}, binary: bytes ? 1 : 0 })
      })
    },
  }
  const context = vm.createContext({ android: { getNamedPort: async () => port } })
  const Bytes = vm.runInContext('Uint8Array', context)
  vm.runInContext(bootstrap, context)
  await context.installRuntime({}, [], { experimentalWebStorage: true, localStorageFile: true })
  async function run(source, ...expected) {
    steps.push(...expected)
    try {
      return await context.evaluateScript(source, true)
    } finally {
      assert.equal(steps.length, 0, 'Missing port request: ' + JSON.stringify(steps[0]))
    }
  }
  return { run, view: () => JSON.parse(vm.runInContext('JSON.stringify(localStorage)', context)) }
}

// 刷新期间覆盖同键、删除旧键，合并对端写入的其他键。提交只含本次实际变动。
test('storageMergesTimerEditsDuringLoad', async () => {
  const { run } = await session()
  await run(`
    globalThis.saved = localStorage
    setTimeout(() => {
      saved.same = 'mine'
      saved.removeItem('old')
      saved.extra = ''
    }, 1)
  `, { load: [['same', 'mine'], ['old', 'delete']] })
  const result = await run(`
    const assert = require('node:assert/strict')
    assert.equal(saved, localStorage)
    const used = Object.keys(saved).reduce((sum, key) => sum + key.length + saved[key].length, 0)
    const fill = 'x'.repeat(5 * 1024 * 1024 - used - 1)
    assert.throws(() => saved.setItem('q', fill + 'x'), { name: 'QuotaExceededError' })
    saved.setItem('q', fill)
    saved.removeItem('q')
    return [saved.length, saved.same, saved.getItem('old'), saved.peer, saved.extra]
  `,
  { load: [['same', 'peer'], ['old', 'delete'], ['peer', 'kept']], fire: true },
  { commit: [['same', 'mine'], ['old', null], ['extra', '']] })
  assert.equal(result, '[3,"mine",null,"kept",""]')
})

// clear 清除整个在途快照，但其后的同一回调写入不能丢失。
test('storageKeepsClearDuringLoad', async () => {
  const { run } = await session()
  await run(`
    setTimeout(() => {
      localStorage.clear()
      localStorage.after = 'new'
    }, 1)
  `, { load: [['before', 'old']] })
  const result = await run('return [Object.keys(localStorage), localStorage.after]',
    { load: [['peer', 'concurrent']], fire: true },
    { commit: [['after', 'new']], clear: true })
  assert.equal(result, '[["after"],"new"]')
})

// 提交失败只回滚该批次，等待回执期间到达的独立写入保留到下次刷新。
test('storageRejectsFailedBatchAndRetainsLaterEdits', async () => {
  const { run, view } = await session()
  await assert.rejects(run(`
    localStorage.name = 'failed'
    setTimeout(() => { localStorage.later = 'kept' }, 1)
  `, { load: [['name', 'prior']] },
  { commit: [['name', 'failed']], fire: true, error: 'quota exceeded' }), /quota exceeded/)
  assert.deepEqual(view(), { name: 'prior', later: 'kept' })
  const result = await run('return [localStorage.name, localStorage.later]',
    { commit: [['later', 'kept']] },
    { load: [['name', 'prior'], ['later', 'kept']] })
  assert.equal(result, '["prior","kept"]')
  await assert.rejects(run('localStorage.clear()', { load: [], error: 'load failed' }), /load failed/)
  assert.equal(await run('return localStorage.length', { load: [['name', 'prior']] }), '1')
})
