const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const parent = fs.mkdtempDisposableSync(path.join(require('os').tmpdir(), 'parity-'))
const cwd = process.cwd()
try {
  process.chdir(parent.path)
  fs.writeFileSync('.env', 'NODE_AUDIT_VALUE=forty-two')
  process.loadEnvFile()
  assert.equal(process.env.NODE_AUDIT_VALUE, 'forty-two')
  assert.ok(fs.existsSync(path.join(parent.path, '.env')))
  process.chdir(cwd)
  const src = path.join(parent.path, 'src')
  const dest = path.join(parent.path, 'copy')
  fs.mkdirSync(src)
  const fd = fs.openSync(path.join(src, 'a.txt'), 'w+')
  try {
    assert.equal(fs.writevSync(fd, [Buffer.from('ab'), Buffer.from('cd')]), 4)
    const buffers = [Buffer.alloc(1), Buffer.alloc(3)]
    assert.equal(fs.readvSync(fd, buffers, 0), 4)
    assert.equal(Buffer.concat(buffers).toString(), 'abcd')
  } finally {
    fs.closeSync(fd)
  }
  await fs.promises.cp(src, dest, { recursive: true })
  assert.deepStrictEqual(fs.globSync('**/*.txt', { cwd: parent.path }).sort(), ['copy/a.txt', 'src/a.txt'])
  const dir = fs.opendirSync(src)
  assert.equal(dir.readSync().name, 'a.txt')
  dir.closeSync()
  const names = []
  for await (const item of await fs.promises.opendir(dest)) names.push(item.name)
  assert.deepStrictEqual(names, ['a.txt'])
  assert.equal(await (await fs.openAsBlob(path.join(dest, 'a.txt'))).text(), 'abcd')
  const file = path.join(parent.path, 'output.log')
  const log = new fs.Utf8Stream({ fd: file, sync: true, minLength: 32 })
  log.write('你好')
  log.flushSync()
  assert.equal(fs.readFileSync(file, 'utf8'), '你好')
  log.end()
  await fs.promises.rm(dest, { recursive: true })
  assert.equal(fs.existsSync(dest), false)
} finally {
  process.chdir(cwd)
  delete process.env.NODE_AUDIT_VALUE
  parent.remove()
}
assert.equal(fs.existsSync(parent.path), false)
'ok'
