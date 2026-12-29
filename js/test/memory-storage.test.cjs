const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

function store() {
  let version = 0
  const folders = new Map()
  return (point, action, changes) => {
    if (!folders.has(point)) folders.set(point, new Map())
    const files = folders.get(point)
    if (action === 'open') return [...files.values()]
    assert.equal(action, 'commit')
    if (changes.some(([file, prior]) => prior !== (files.get(file)?.[1] ?? 0))) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    }
    version++
    for (const [name, , value] of changes) {
      if (value) files.set(name, [name, version, value])
      else files.delete(name)
    }
    return version
  }
}

function sessions(t, memoryMounts = ['/']) {
  const memoryTransport = store()
  let sessionId = 0
  return async () => {
    const run = await sandbox({}, {}, { memoryFileSystem: true, memoryMounts, memoryTransport, sessionId: ++sessionId })
    t.after(run.close)
    return source => run("const fs = require('node:fs');\n" + source, true)
  }
}

// 复用同一内存目录，验证二进制、权限、目录改名、链接和删除。
test('reopenMemoryDirectory', async t => {
  const open = sessions(t)
  const first = await open()
  await first(`
    fs.mkdirSync('/d/n', { recursive: true })
    fs.writeFileSync('/d/n/file', Buffer.from([0, 255, 3]))
    fs.chmodSync('/d/n/file', 0o600)
    fs.linkSync('/d/n/file', '/d/copy')
    fs.symlinkSync('n/file', '/d/current')
  `)
  const second = await open()
  assert.equal(await second(`
    fs.appendFileSync('/d/copy', '!')
    fs.renameSync('/d', '/work')
    fs.readFileSync('/work/current').toString('hex')
  `), '00ff0321')
  const third = await open()
  assert.equal(await third(`
    require('assert/strict').equal(fs.statSync('/work/n/file').mode & 0o777, 0o600)
    fs.unlinkSync('/work/copy')
    fs.readFileSync('/work/current').toString('hex')
  `), '00ff0321')
  assert.equal(await (await open())("!fs.existsSync('/d') && !fs.existsSync('/work/copy')"), 'true')
})

// 每个挂载只保留自己的内容，未授权的临时路径不随新会话重开。
test('memoryMountIsolation', async t => {
  const open = sessions(t, ['/a', '/b'])
  await (await open())(`
    await fs.promises.writeFile('/a/file', 'a')
    fs.writeFileSync('/b/file', 'b')
    fs.writeFileSync('/other', 'private')
  `)
  assert.equal(await (await open())(`
    !fs.existsSync('/other') && fs.readFileSync('/a/file', 'utf8') + fs.readFileSync('/b/file', 'utf8')
  `), 'ab')
})

// 两个活动视图不能用旧内容静默覆盖已提交的同名文件。
test('memoryCommitConflict', async t => {
  const open = sessions(t)
  const first = await open()
  const other = await open()
  await first("fs.writeFileSync('/n', 'new')")
  await assert.rejects(other("fs.writeFileSync('/n', 'old')"), /EBUSY/)
  assert.equal(await (await open())("fs.readFileSync('/n', 'utf8')"), 'new')
})

// 改名先于前一次写入的回执，旧目录已被移走的子文件不能重新出现。
test('renameDuringMemoryCommit', async t => {
  const open = sessions(t)
  await (await open())(`
    fs.mkdirSync('/before')
    fs.writeFileSync('/before/item', 'hello')
    await Promise.resolve()
    fs.renameSync('/before', '/after')
  `)
  const next = await open()
  assert.equal(await next("!fs.existsSync('/before') && fs.readFileSync('/after/item', 'utf8')"), 'hello')
})

// 项目资源只在当前会话按需读取。宿主更新后能读到新版，用户覆盖则优先使用卷内文件。
test('reopenWithLazyResource', async t => {
  const memoryTransport = store()
  let loads = 0
  async function open(value) {
    const run = await sandbox({}, {}, {
      memoryFileSystem: true, memoryMounts: ['/'], memoryTransport,
      wasmFiles: { 'data/item.wasm': () => { loads++; return Buffer.from(value) } },
    })
    t.after(run.close)
    return run
  }
  const read = "await require('node:fs/promises').readFile('/data/item.wasm', 'utf8')"
  const first = await open('first')
  assert.equal(loads, 0)
  assert.equal(await first(read, true), 'first')
  const second = await open('next')
  assert.equal(loads, 1)
  assert.equal(await second(read, true), 'next')
  await second("require('node:fs').writeFileSync('/data/item.wasm', 'saved')", true)
  assert.equal(await (await open('last'))(read, true), 'saved')
  assert.equal(loads, 2)
})

// 第一次写入尚未回执时追加第二次写入，子进程必须读到最新值，spawn 仍立即返回逻辑 PID。
test('openChildAfterPendingCommit', async t => {
  const memory = store()
  let observed
  const run = await sandbox({}, {}, {
    memoryFileSystem: true, memoryMounts: ['/data'], childProcesses: true,
    async memoryTransport(...args) {
      const result = memory(...args)
      if (args[1] === 'commit') await new Promise(resolve => setImmediate(resolve))
      return result
    },
    childTransport(id, method) {
      if (method === 'start') {
        const [[, , entry]] = memory('/data', 'open')
        observed = Buffer.from(entry.data, 'base64').toString()
        return null
      }
      if (method === 'wait') return 0
      if (method === 'release') return null
      throw Error('Unexpected child request ' + method)
    },
  })
  t.after(run.close)
  const result = await run(`
    const fs = require('node:fs')
    fs.writeFileSync('/data/item', 'one')
    await Promise.resolve()
    fs.writeFileSync('/data/item', 'two')
    const child = require('node:child_process').spawn('node', [], { stdio: 'ignore' })
    require('node:assert/strict').ok(child.pid > 0)
    await require('node:events').once(child, 'close')
  `, true)
  assert.equal(result, '[0,null]')
  assert.equal(observed, 'two')
})
