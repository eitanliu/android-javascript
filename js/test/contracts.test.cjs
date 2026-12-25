const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sandbox = require('./sandbox.cjs')

const folder = path.join(__dirname, 'contracts')
const exits = path.join(__dirname, 'process-exit')

// 内存卷与宿主目录使用同一组流式文件写入断言。
test('streamWritesInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/parity-stream-write.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

// 路径写入遇到上游异常或取消时释放自有句柄，调用方传入的句柄仍可使用。
test('streamWriterHandleOwnership', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const io = require('node:fs/promises')
    const open = io.open.bind(io)
    const handles = []
    io.open = async (...args) => {
      const handle = await open(...args)
      handles.push(handle)
      return handle
    }
    const controller = new AbortController()
    async function* pieces(cancel) {
      yield 'first'
      if (!cancel) throw Error('source')
      controller.abort()
      yield 'last'
    }
    const errors = []
    for (const cancel of [false, true]) {
      try {
        await io.writeFile('target', pieces(cancel), { signal: controller.signal })
      } catch (error) {
        errors.push(error.code ?? error.message)
      }
    }
    const caller = await io.open('target', 'a')
    try {
      await caller.writeFile(['last'])
      return [errors, handles.map(handle => handle.fd === -1)]
    } finally {
      await caller.close()
    }
  `, true)
  assert.deepEqual(JSON.parse(result), [['source', 'ABORT_ERR'], [true, true, false]])
})

// 文件 Blob 在内存卷上采用同一份惰性读取、切片和失效断言。
test('fileBlobsInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/parity-file-blob.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

// 观察内存卷的真实文件句柄，创建时只取元数据，取消、读完和读失败后均不应残留句柄。
test('fileBlobHandleLifetime', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const fs = require('node:fs')
    const io = fs.promises
    const open = io.open.bind(io)
    const active = new Set()
    io.open = async (...args) => {
      const handle = await open(...args)
      active.add(handle)
      const close = handle.close.bind(handle)
      handle.close = async () => {
        await close()
        active.delete(handle)
      }
      return handle
    }
    fs.writeFileSync('source', Buffer.alloc(150000))
    const blob = await fs.openAsBlob('source')
    const reader = blob.stream().getReader()
    const counts = [active.size]
    await reader.read()
    counts.push(active.size)
    await reader.cancel()
    counts.push(active.size)
    await blob.bytes()
    counts.push(active.size)
    fs.writeFileSync('source', 'changed')
    await require('node:assert/strict').rejects(blob.text(), { name: 'NotReadableError' })
    return [...counts, active.size]
  `, true)
  assert.deepEqual(JSON.parse(result), [0, 1, 0, 0, 0])
})

// 同一组文件流和递归目录断言在内存卷直接执行，不能触发宿主文件端口。
test('fileStreamsInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/file-streams.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

// 内存卷直接执行间接文件调用，不进入目录端口。
test('indirectFilesInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/indirect-files.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

// 目录过滤、文件 URL 和链接循环在内存卷不依赖宿主端口。
test('globInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/glob.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

// 内存卷的文件与链接分别保留秒的小数，后续写入使原时间失效。
test('preciseTimesInMemory', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const script = fs.readFileSync(path.join(__dirname, 'host-contracts/timestamps.js'), 'utf8')
  assert.equal(await run(script, true), 'ok')
})

for (const file of fs.readdirSync(exits).filter(name => name.endsWith('.js'))) {
  for (const memoryFileSystem of [false, true]) {
    // 退出码和会话终止不能由脚本的 catch 改写。
    test(file + (memoryFileSystem ? ' memory' : ''), { timeout: 5000 }, async t => {
      const run = await sandbox({}, {}, { memoryFileSystem })
      t.after(run.close)
      const source = fs.readFileSync(path.join(exits, file), 'utf8')
      await assert.rejects(run(source, true), { exitCode: Number(/-(\d+)\.js$/.exec(file)[1]) })
    })
  }
}
for (const file of fs.readdirSync(folder).filter(name => name.endsWith('.js'))) {
  const modes = file.startsWith('parity-memory') ? [true] : file.startsWith('parity-') ? [false, true] : [false]
  for (const memoryFileSystem of modes) {
    // 两端使用同一份行为断言，共有模块再用另一种文件模式复核。
    test(path.basename(file, '.js') + (memoryFileSystem ? ' memory' : ''), async t => {
      const run = await sandbox({}, {}, { memoryFileSystem })
      t.after(run.close)
      const source = fs.readFileSync(path.join(folder, file), 'utf8')
      assert.equal(await run(source, true), 'ok')
    })
  }
}
