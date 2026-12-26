const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 宿主文件接口和 WASI 的内存卷授权相互独立。即使有虚拟根也不能把目录传给同步 WASM 导入。
test('wasiHostPreopensDenied', async t => {
  for (const options of [{}, { fileRoot: '/virtual' }]) {
    const run = await sandbox({}, {}, options)
    t.after(run.close)
    assert.equal(await run(`
      const { WASI } = require('node:wasi')
      try {
        new WASI({ version: 'preview1', preopens: { '/guest': '/virtual' } })
        return 'opened'
      } catch (error) {
        return [error.code, error.errno, error.message.includes('/virtual')]
      }
    `, true), '["UVWASI_ENOTCAPABLE",76,false]')
  }
})

// 以下越界、换链和权限收缩场景仅使用纯内存卷，既不创建也不读取宿主文件。
test('wasiMemoryDirectoryBoundaries', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const { WASI } = require('node:wasi')
    fs.mkdirSync('/scope/sub', { recursive: true })
    fs.mkdirSync('/scope-other')
    fs.writeFileSync('/scope/item', 'safe')
    fs.writeFileSync('/scope-other/item', 'untouched')
    fs.symlinkSync('../scope-other', '/scope/out')
    fs.symlinkSync('/scope-other', '/scope/absolute')
    fs.symlinkSync('../item', '/scope/sub/within')
    fs.symlinkSync('cycle', '/scope/cycle')
    function open() {
      const wasi = new WASI({ version: 'preview1', preopens: { '/guest': '/scope' } })
      const instance = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)))
      wasi.finalizeBindings(instance, { memory })
      return wasi.wasiImport
    }
    const memory = new WebAssembly.Memory({ initial: 1 })
    const bytes = Buffer.from(memory.buffer)
    const api = open()
    const other = open()
    function pathOpen(name, flags = 0, rights = 2n, lookup = 1, directory = 3, inherited = 0n) {
      const size = bytes.write(name, 64)
      return api.path_open(directory, lookup, 64, size, flags, rights, inherited, 0, 0)
    }
    assert.equal(pathOpen('../scope-other/item', 8, 64n), 76)
    assert.equal(pathOpen('/scope-other/item', 8, 64n), 76)
    assert.equal(pathOpen('out/item', 8, 64n), 76)
    assert.equal(pathOpen('absolute/item', 8, 64n), 76)
    assert.equal(pathOpen('out/created', 1, 64n), 76)
    assert.equal(pathOpen('cycle'), 32)
    for (const name of ['out', 'absolute']) {
      const size = bytes.write(name, 64)
      assert.equal(api.path_filestat_get(3, 0, 64, size, 256), 0)
      assert.equal(bytes[272], 7)
      assert.equal(api.path_filestat_get(3, 1, 64, size, 256), 76)
      assert.equal(pathOpen(name, 0, 2n, 0), 32)
      assert.equal(pathOpen(name), 76)
    }
    assert.equal(pathOpen('sub/within', 0, 2n, 0), 32)
    assert.equal(pathOpen('sub/within'), 0)
    const fd = bytes.readUInt32LE(0)
    assert.equal(other.fd_close(fd), 8)
    bytes.writeUInt32LE(128, 16)
    bytes.writeUInt32LE(4, 20)
    assert.equal(api.fd_read(fd, 16, 1, 32), 0)
    assert.equal(bytes.toString('utf8', 128, 132), 'safe')
    assert.equal(api.fd_write(fd, 16, 1, 32), 76)
    assert.equal(api.fd_fdstat_set_rights(fd, 66n, 0n), 76)
    assert.equal(api.fd_close(fd), 0)
    assert.equal(api.fd_read(fd, 16, 1, 32), 8)

    // 同一节点在两个 WASI 实例中打开，最后一个句柄关闭前不能回收其编号。
    fs.writeFileSync('/scope/shared', 'old')
    const ino = fs.statSync('/scope/shared').ino
    assert.equal(pathOpen('shared'), 0)
    const first = bytes.readUInt32LE(0)
    assert.equal(other.path_open(3, 0, 64, 6, 0, 2n, 0n, 0, 0), 0)
    const second = bytes.readUInt32LE(0)
    assert.equal(api.path_unlink_file(3, 64, 6), 0)
    assert.equal(api.fd_close(first), 0)
    fs.writeFileSync('/scope/shared', 'new')
    assert.notEqual(fs.statSync('/scope/shared').ino, ino)
    assert.equal(other.fd_read(second, 16, 1, 32), 0)
    assert.equal(bytes.toString('utf8', 128, 131), 'old')
    assert.equal(other.fd_close(second), 0)
    fs.writeFileSync('/scope/recycled', 'next')
    assert.equal(fs.statSync('/scope/recycled').ino, ino)

    assert.equal(pathOpen('sub', 2, 8192n, 0, 3, 2n), 0)
    const sub = bytes.readUInt32LE(0)
    assert.equal(pathOpen('../item', 0, 2n, 1, sub), 76)
    assert.equal(pathOpen('within', 0, 2n, 1, sub), 76)
    assert.equal(pathOpen('new', 1, 64n, 1, sub), 76)
    assert.equal(fs.existsSync('/scope/sub/new'), false)
    fs.renameSync('/scope/sub', '/scope/moved')
    fs.symlinkSync('/scope-other', '/scope/sub')
    assert.equal(pathOpen('item', 0, 2n, 1, sub), 76)
    assert.equal(pathOpen('sub/item', 8, 64n), 76)
    assert.equal(api.fd_fdstat_set_rights(3, 8192n, 2n), 0)
    assert.equal(pathOpen('item', 8, 64n), 76)
    assert.equal(fs.readFileSync('/scope/item', 'utf8'), 'safe')
    assert.equal(fs.readFileSync('/scope-other/item', 'utf8'), 'untouched')
    assert.equal(fs.existsSync('/scope-other/created'), false)
    return 'ok'
  `, true)
  assert.equal(result, 'ok')
})

// 只有私有卷参与写权限与路径边界测试。失败操作不能改写源、目标或符号链接指向的数据。
test('wasiMemoryDirectoryMutations', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const { WASI } = require('node:wasi')
    fs.mkdirSync('/scope/first', { recursive: true })
    fs.mkdirSync('/scope/second')
    fs.mkdirSync('/outside')
    fs.writeFileSync('/scope/first/item', 'source')
    fs.writeFileSync('/scope/second/item', 'target')
    fs.writeFileSync('/outside/item', 'untouched')
    fs.symlinkSync('../outside', '/scope/link')
    const memory = new WebAssembly.Memory({ initial: 1 })
    const bytes = Buffer.from(memory.buffer)
    const wasi = new WASI({ version: 'preview1', preopens: { '/guest': '/scope' } })
    wasi.finalizeBindings(new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))), { memory })
    const api = wasi.wasiImport
    const mkdir = name => api.path_create_directory(3, 64, bytes.write(name, 64))
    const rmdir = name => api.path_remove_directory(3, 64, bytes.write(name, 64))
    const unlink = name => api.path_unlink_file(3, 64, bytes.write(name, 64))
    const move = (from, to, source = 3, target = 3) =>
      api.path_rename(source, 64, bytes.write(from, 64), target, 128, bytes.write(to, 128))
    function directory(name, rights) {
      assert.equal(api.path_open(3, 0, 64, bytes.write(name, 64), 2, rights, 0n, 0, 0), 0)
      return bytes.readUInt32LE(0)
    }
    assert.equal(mkdir('first'), 20)
    assert.equal(mkdir('missing/child'), 44)
    assert.equal(mkdir('first/item/child'), 54)
    assert.equal(rmdir('first'), 55)
    assert.equal(rmdir('first/item'), 54)
    assert.equal(unlink('first'), 31)
    assert.equal(unlink('missing'), 44)
    assert.equal(move('missing', 'second/item'), 44)
    assert.equal(move('first', 'first/inside'), 28)
    assert.equal(move('first', 'second'), 55)
    assert.equal(move('first/item', 'second'), 31)
    assert.equal(move('first', 'second/item'), 54)
    assert.equal(mkdir('link/created'), 76)
    assert.equal(rmdir('../outside'), 76)
    assert.equal(unlink('link/item'), 76)
    assert.equal(move('link/item', 'second/item'), 76)
    assert.equal(move('first/item', '../outside/item'), 76)
    assert.equal(move('first/item', '/outside/item'), 76)
    assert.equal(fs.readFileSync('/scope/first/item', 'utf8'), 'source')
    assert.equal(fs.readFileSync('/scope/second/item', 'utf8'), 'target')

    // 末尾链接允许单独改名和删除，不能借链接进入另一目录。
    assert.equal(move('link', 'alias'), 0)
    assert.equal(fs.lstatSync('/scope/alias').isSymbolicLink(), true)
    assert.equal(unlink('alias'), 0)
    assert.equal(fs.readFileSync('/outside/item', 'utf8'), 'untouched')
    assert.deepEqual(fs.readdirSync('/outside'), ['item'])

    // 两端分别需要源与目标权限，降低后不能再次扩权；替换名称不影响先前打开的文件。
    const source = directory('first', 65536n)
    const target = directory('second', 131072n | 16384n)
    const opened = fs.openSync('/scope/second/item', 'r')
    try {
      assert.equal(move('item', 'item', target, source), 76)
      assert.equal(move('item', 'item', source, target), 0)
      assert.equal(fs.readFileSync('/scope/second/item', 'utf8'), 'source')
      assert.equal(fs.readFileSync(opened, 'utf8'), 'target')
    } finally {
      fs.closeSync(opened)
    }
    assert.equal(api.fd_fdstat_set_rights(target, 16384n, 0n), 0)
    assert.equal(api.fd_fdstat_set_rights(target, 131072n | 16384n, 0n), 76)
    fs.writeFileSync('/scope/first/next', 'new')
    assert.equal(move('next', 'item', source, target), 76)
    assert.equal(api.fd_readdir(source, 256, 64, 0n, 16), 76)
    assert.equal(api.fd_readdir(target, 65530, 64, 0n, 16), 61)
    assert.equal(api.fd_readdir(target, 256, 64, 0n, 16), 0)
    assert.equal(bytes.readUInt32LE(16), 28)
    assert.equal(bytes.toString('utf8', 280, 284), 'item')
    fs.renameSync('/scope/second', '/scope/renamed')
    fs.symlinkSync('/outside', '/scope/second')
    assert.equal(api.fd_readdir(target, 256, 64, 0n, 16), 76)
    assert.equal(api.fd_close(target), 0)
    assert.equal(api.fd_readdir(target, 256, 64, 0n, 16), 8)
    assert.equal(api.fd_fdstat_set_rights(3, 16384n, 0n), 0)
    assert.equal(mkdir('denied'), 76)
    assert.equal(unlink('first/next'), 76)
    assert.equal(rmdir('first'), 76)
    assert.equal(fs.readFileSync('/scope/first/next', 'utf8'), 'new')
    assert.equal(fs.existsSync('/scope/denied'), false)
    return 'ok'
  `, true)
  assert.equal(result, 'ok')
})
