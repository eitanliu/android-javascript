// 每轮在专用工作目录操作同一份文件，分别验证内存卷和宿主授权目录。
async function fileEntries(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const path = require('node:path')
  const { once } = require('node:events')
  const io = fs.promises
  const directory = 'file-entries'
  const filename = path.join(directory, 'note.txt')
  const expected = Buffer.from('line 1\n第二行')

  function exists(file) {
    return new Promise((resolve, reject) => {
      let returned = false
      const result = fs.exists(file, (...args) => {
        if (!returned || args.length !== 1) return reject(Error('Unexpected fs.exists callback'))
        resolve(args[0])
      })
      assert.equal(result, undefined)
      returned = true
    })
  }

  function call(name, ...args) {
    return new Promise((resolve, reject) => {
      let ready = false
      const result = fs[name](...args, (error, ...values) => {
        if (!ready) return reject(Error('Early callback for ' + name))
        if (error) reject(error)
        else resolve(values)
      })
      assert.equal(result, undefined)
      queueMicrotask(() => { ready = true })
    })
  }

  assert.deepEqual(await call('mkdir', directory), [])
  try {
    assert.equal(await exists(filename), false)
    const output = fs.createWriteStream(filename)
    const finished = once(output, 'close')
    output.write('line 1\n')
    output.end('第二行')
    await finished
    assert.equal(output.bytesWritten, expected.length)
    assert.deepEqual(await call('access', filename), [])
    assert.deepEqual(await call('mkdir', directory, { recursive: true }), [])
    const storage = new Uint8Array(expected.length + 2).fill(0xff)
    const [view] = await call('readFile', filename, { buffer: storage.subarray(1, -1) })
    assert.ok(Buffer.isBuffer(view))
    assert.equal(view.buffer, storage.buffer)
    assert.equal(view.byteOffset, 1)
    assert.deepEqual(view, expected)
    assert.equal(storage[0], 0xff)
    assert.equal(storage.at(-1), 0xff)
    let size
    const [text] = await call('readFile', filename, {
      encoding: 'utf8',
      buffer(length) {
        size = length
        return Buffer.alloc(length)
      },
    })
    assert.equal(size, expected.length)
    assert.equal(text, expected.toString())
    await assert.rejects(call('readFile', filename, { buffer: Buffer.alloc(1) }), { code: 'ERR_INVALID_ARG_VALUE' })
    assert.equal(await exists(filename), true)
    assert.equal(await io.access(filename, fs.constants.R_OK), undefined)
    assert.deepEqual(await io.readdir(directory), ['note.txt'])
    const entries = await io.readdir(directory, { withFileTypes: true })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].name, 'note.txt')
    assert.equal(entries[0].isFile(), true)
    const parent = await io.realpath(directory)
    const real = await io.realpath(filename)
    assert.equal(path.isAbsolute(real), true)
    assert.equal(real, path.join(parent, 'note.txt'))
    const handle = await io.open(real, 'r')
    try {
      assert.deepEqual(await handle.readFile(), expected)
    } finally {
      await handle.close()
    }

    // 回调入口独立打开描述符，避免把 FileHandle.close() 的成功误作 fs.close 的证据。
    const [fd] = await call('open', filename, 'r+')
    try {
      const data = Buffer.from('!abc?')
      const [written, original] = await call('write', fd, data, { offset: 1, length: 3, position: 0 })
      assert.equal(written, 3)
      assert.equal(original, data)
      const buffers = [Buffer.alloc(1), Buffer.alloc(2)]
      const [count, result] = await call('readv', fd, buffers, 0)
      assert.equal(count, 3)
      assert.equal(result, buffers)
      assert.equal(Buffer.concat(buffers).toString(), 'abc')
    } finally {
      assert.deepEqual(await call('close', fd), [])
    }
    await assert.rejects(new Promise((resolve, reject) => {
      fs.fstat(fd, (error, value) => error ? reject(error) : resolve(value))
    }), { code: 'EBADF' })
  } finally {
    await io.rm(directory, { recursive: true, force: true })
  }
  assert.equal(await exists(filename), false)
  return 'ok'
}

// 同一份只读夹具区分空路径、显式工作目录和有效文件。宿主卷中的同步入口仍使用真实调用点。
async function emptyPaths() {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const io = require('node:fs/promises')
  const file = 'file/entry.txt'
  for (const path of ['.', process.cwd()]) {
    assert.equal(fs.statSync(path).isDirectory(), true)
    assert.equal((await io.stat(path)).isDirectory(), true)
  }
  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.accessSync(file), undefined)
  assert.equal(await io.access(file), undefined)
  assert.equal(fs.lstatSync(file).isFile(), true)
  assert.equal((await io.lstat(file)).isFile(), true)
  assert.ok(fs.statfsSync(file).bsize > 0)
  assert.ok((await io.statfs(file)).bsize > 0)
  assert.equal(fs.readFileSync(file, 'utf8'), 'entry')
  assert.equal(await io.readFile(file, 'utf8'), 'entry')
  const fd = fs.openSync(file, 'r')
  try {
    assert.ok(Number.isInteger(fd) && fd >= 0)
  } finally {
    fs.closeSync(fd)
  }
  const handle = await io.open(file, 'r')
  try {
    assert.ok(Number.isInteger(handle.fd) && handle.fd >= 0)
  } finally {
    await handle.close()
  }
  assert.deepEqual(fs.readdirSync('file'), ['entry.txt'])
  assert.deepEqual(await io.readdir('file'), ['entry.txt'])
  const sync = fs.opendirSync('file')
  try {
    assert.equal(sync.readSync().name, 'entry.txt')
  } finally {
    sync.closeSync()
  }
  const dir = await io.opendir('file')
  try {
    assert.equal((await dir.read()).name, 'entry.txt')
  } finally {
    await dir.close()
  }
  for (const path of ['', Buffer.alloc(0)]) {
    assert.equal(fs.existsSync(path), false)
    assert.equal(fs.statSync(path, { throwIfNoEntry: false }), undefined)
    assert.equal(fs.lstatSync(path, { throwIfNoEntry: false }), undefined)
    assert.equal(await io.stat(path, { throwIfNoEntry: false }), undefined)
    function expect(syscall, sync = false) {
      return error => {
        assert.equal(error.code, 'ENOENT')
        assert.equal(error.errno, -2)
        assert.equal(error.syscall, syscall)
        const noPath = sync && syscall === 'opendir'
        assert.equal(Object.hasOwn(error, 'path'), !noPath)
        if (!noPath) assert.equal(error.path, '')
        assert.equal(error.message, 'ENOENT: no such file or directory, ' + syscall + (noPath ? '' : " ''"))
        return true
      }
    }
    for (const name of ['access', 'stat', 'lstat', 'statfs', 'readFile', 'open', 'readdir', 'opendir']) {
      const syscall = name === 'readFile' ? 'open' : name === 'readdir' ? 'scandir' : name
      assert.throws(() => fs[name + 'Sync'](path), expect(syscall, true))
      await assert.rejects(io[name](path), expect(syscall))
    }
    const signal = AbortSignal.abort('cancel')
    await assert.rejects(io.readFile(path, { signal }), { code: 'ABORT_ERR', cause: 'cancel' })
    assert.throws(() => fs.readFileSync(path, { signal }), expect('open'))
    assert.throws(() => fs.openSync(path, 'bad'), { code: 'ERR_INVALID_ARG_VALUE' })
    await assert.rejects(io.open(path, 'bad'), { code: 'ERR_INVALID_ARG_VALUE' })
  }
  return 'ok'
}

export function fileEvidenceCases() {
  const apis = [
    'node:fs.access', 'node:fs.mkdir', 'node:fs.readFile', 'node:fs.open', 'node:fs.readv', 'node:fs.write',
    'node:fs.close', 'node:fs.createWriteStream', 'node:fs.exists',
    'node:fs.promises.access', 'node:fs.promises.open', 'node:fs.promises.readdir', 'node:fs.promises.realpath',
  ]
  const verificationTypes = Object.fromEntries(apis.map(id => [id, 'call']))
  const modes = ['memory', 'files']
  const cases = modes.map(mode => ({
    id: 'behavior/file-entries-' + mode, filename: 'behavior/file-entries-' + mode + '.cjs',
    category: 'behavior', mode, modules: ['node:fs'], apis, verifiedApis: apis, verificationTypes,
    source: 'return await (' + fileEntries.toString() + ')(require)',
  }))
  const reads = ['access', 'stat', 'lstat', 'statfs', 'readFile', 'open', 'readdir', 'opendir']
  const paths = ['node:fs.existsSync', ...reads.flatMap(name => ['node:fs.' + name + 'Sync', 'node:fs/promises.' + name])]
  for (const mode of modes) {
    const id = 'behavior/empty-path-' + mode
    cases.push({
      id, filename: id + '.cjs', category: 'behavior', mode, modules: ['node:fs', 'node:fs/promises'],
      apis: paths, verifiedApis: paths, verificationTypes: Object.fromEntries(paths.map(id => [id, 'call'])),
      fixtures: [{ path: 'file/entry.txt', base64: Buffer.from('entry').toString('base64') }],
      source: 'return await (' + emptyPaths.toString() + ')()',
    })
  }
  return cases
}
