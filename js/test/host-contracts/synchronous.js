const assert = require('node:assert/strict')
const fs = require('node:fs')
const { readFileSync: read, writeFileSync: write } = fs
const path = require('node:path')
const original = process.cwd()
const parent = fs.mkdtempDisposableSync('host-')
const first = path.basename(parent.path)
assert.match(first, /^host-[a-zA-Z0-9]{6}$/)
try {
  process.chdir(parent.path)
  assert.equal(path.basename(process.cwd()), first)
  write('.env', 'HOST_SYNC=loaded\nPRESERVE=changed')
  process.env.PRESERVE = 'kept'
  assert.equal(process.loadEnvFile(), undefined)
  assert.equal(process.env.HOST_SYNC, 'loaded')
  assert.equal(process.env.PRESERVE, 'kept')
  const log = new fs.Utf8Stream({ fd: 'events.log', sync: true, minLength: 32, fsync: true })
  assert.ok(log.fd >= 0)
  assert.equal(log.write('one'), true)
  assert.equal(read('events.log', 'utf8'), '')
  log.flushSync()
  assert.equal(read('events.log', 'utf8'), 'one')
  log.write('two')
  log.end()
  assert.equal(read('events.log', 'utf8'), 'onetwo')
  const { report } = process
  const { excludeEnv, excludeNetwork } = report
  try {
    report.excludeEnv = true
    report.excludeNetwork = true
    assert.equal(report.writeReport('info.json', new Error('message')), 'info.json')
    assert.equal(JSON.parse(read('info.json', 'utf8')).javascriptStack.message, 'Error: message')
  } finally {
    Object.assign(report, { excludeEnv, excludeNetwork })
  }
  assert.equal(fs.mkdirSync('base/nested', { recursive: true }), 'base')
  assert.equal(fs.mkdirSync('base/nested', { recursive: true }), undefined)
  const tmp = fs.mkdtempSync('base/nested/a-')
  assert.match(tmp, /^base\/nested\/a-[a-zA-Z0-9]{6}$/)
  const file = path.join(tmp, 'log.txt')
  const save = value => write(file, value, { flag: 'wx' })
  function readText() {
    return read(file, 'utf8')
  }
  assert.equal(save('hi'), undefined)
  assert.equal(readText(), 'hi')
  fs.appendFileSync(file, '!')
  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.accessSync(file, fs.R_OK), undefined)
  assert.equal(fs.statSync(file).size, 3)
  assert.equal(fs.statSync('missing', { throwIfNoEntry: false }), undefined)
  assert.equal(fs.lstatSync(file).isFile(), true)
  assert.equal(fs.realpathSync.native(file), path.join(process.cwd(), file))
  const full = await new Promise((resolve, reject) => {
    fs.realpath.native(file, { encoding: 'buffer' }, (error, result) => error ? reject(error) : resolve(result))
  })
  assert.ok(Buffer.isBuffer(full))
  assert.equal(full.toString(), path.join(process.cwd(), file))
  try {
    save('overwritten')
    assert.fail('Exclusive creation succeeded twice')
  } catch (error) {
    assert.equal(error.code, 'EEXIST')
  }
  assert.equal(readText(), 'hi!')
  fs.chmodSync(file, 0o600)
  fs.chownSync(file, -1, -1)
  fs.lchmodSync(file, 0o600)
  fs.lchownSync(file, -1, -1)
  fs.utimesSync(file, 100, 101)
  assert.equal(fs.statSync(file).mtimeMs, 101000)
  fs.lutimesSync(file, 200, 201)
  assert.equal(fs.statSync(file).mtimeMs, 201000)
  const fd = fs.openSync(file, 'r+')
  try {
    fs.fchmodSync(fd, 0o600)
    fs.fchownSync(fd, -1, -1)
    fs.futimesSync(fd, 300, 301)
    assert.equal(fs.fstatSync(fd).mtimeMs, 301000)
    assert.equal(fs.writeSync(fd, 'xy', 1), 2)
    assert.equal(fs.writevSync(fd, [Buffer.of(49), Buffer.of(50)], 3), 2)
    fs.fdatasyncSync(fd)
    fs.fsyncSync(fd)
    const buffer = Buffer.alloc(3)
    assert.equal(fs.readSync(fd, buffer, 0, 3, 0), 3)
    assert.equal(buffer.toString(), 'hxy')
    const parts = [Buffer.alloc(2), Buffer.alloc(3)]
    assert.equal(fs.readvSync(fd, parts, 0), 5)
    assert.equal(Buffer.concat(parts).toString(), 'hxy12')
    fs.ftruncateSync(fd, 4)
    assert.equal(fs.readFileSync(fd, 'utf8'), 'hxy1')
  } finally {
    fs.closeSync(fd)
  }
  fs.truncateSync(file, 3)
  assert.equal(readText(), 'hxy')
  assert.deepStrictEqual(fs.readdirSync(tmp), ['log.txt'])
  const dir = fs.opendirSync(tmp)
  assert.equal(dir.path, tmp)
  assert.equal(dir.readSync().name, 'log.txt')
  dir.closeSync()
  assert.deepStrictEqual(fs.globSync('**/*.txt', { cwd: 'base' }), [file.slice(5)])
  assert.equal(typeof fs.statfsSync(file, { bigint: true }).blocks, 'bigint')
  fs.copyFileSync(file, 'copy')
  fs.renameSync('copy', 'renamed')
  fs.symlinkSync('renamed', 'sym')
  assert.equal(fs.lstatSync('sym').isSymbolicLink(), true)
  assert.equal(fs.readlinkSync('sym'), 'renamed')
  const stamp = fs.statSync('renamed').mtimeMs
  fs.lutimesSync('sym', 400, 401)
  assert.equal(fs.lstatSync('sym').mtimeMs, 401000)
  assert.equal(fs.statSync('renamed').mtimeMs, stamp)
  fs.unlinkSync('sym')
  fs.cpSync('base', 'backup', { recursive: true })
  assert.equal(read(path.join('backup', file.slice(5)), 'utf8'), 'hxy')
  fs.rmSync('backup', { recursive: true })
  fs.unlinkSync(file)
  fs.rmdirSync(tmp)
  try {
    fs.linkSync('missing', 'bad')
    assert.fail('Missing source linked')
  } catch (error) {
    assert.equal(error.code, 'ENOENT')
  }
  const previous = process.cwd()
  try {
    process.chdir('renamed')
    assert.fail('File used as directory')
  } catch (error) {
    assert.equal(error.code, 'ENOTDIR')
    assert.equal(process.cwd(), previous)
  }
} finally {
  delete process.env.HOST_SYNC
  delete process.env.PRESERVE
  process.chdir(original)
  parent.remove()
}
assert.equal(fs.existsSync(parent.path), false)
'ok'
