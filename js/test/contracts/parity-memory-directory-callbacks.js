const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// 回调应在函数返回后交付结果，access 只返回错误参数。
function invoke(name, ...args) {
  return new Promise((resolve, reject) => {
    let returned = false
    const result = fs[name](...args, (error, ...values) => {
      if (error) return reject(error)
      assert.equal(returned, true)
      assert.equal(error, null)
      resolve(values)
    })
    assert.equal(result, undefined)
    returned = true
  })
}

const root = fs.mkdtempSync('directory-')
try {
  const first = path.join(root, 'one')
  const folder = path.join(first, 'two')
  const file = path.join(folder, 'note.txt')
  assert.deepEqual(await invoke('mkdir', folder, { recursive: true }), [first])
  assert.deepEqual(await invoke('mkdir', folder, { recursive: true }), [])
  assert.deepEqual(await invoke('mkdir', path.join(root, 'empty')), [])
  const syncParent = path.join(root, 'sync')
  assert.equal(fs.mkdirSync(path.join(syncParent, 'child'), { recursive: true }), syncParent)
  const promiseParent = path.join(root, 'promise')
  const destination = path.join(promiseParent, 'child')
  assert.equal(await fs.promises.mkdir(destination, { recursive: true }), promiseParent)
  assert.equal(await fs.promises.mkdir(destination, { recursive: true }), undefined)
  assert.equal((await fs.promises.stat(folder)).isDirectory(), true)
  const text = '第二行\n🪶'
  await fs.promises.writeFile(file, text)
  assert.deepEqual(await invoke('access', file, fs.constants.R_OK), [])
  const [bytes] = await invoke('readFile', file)
  assert.ok(Buffer.isBuffer(bytes))
  assert.deepEqual(bytes, Buffer.from(text))
  assert.deepEqual(await invoke('readFile', file, { encoding: 'utf8' }), [text])
  const stat = await fs.promises.stat(file)
  assert.equal(stat.isFile(), true)
  assert.equal(stat.size, bytes.length)
  assert.equal((await fs.promises.stat(file, { bigint: true })).size, BigInt(bytes.length))

  // 只更改本例新建的普通文件，不从内存卷推断宿主对符号链接的权限支持。
  await invoke('lchmod', file, 0o640)
  assert.equal(fs.statSync(file).mode & 0o777, 0o640)
  fs.lchmodSync(file, 0o600)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)

  // opendir 返回公开的 Dir 实例。遍历完成后目录已自动关闭。
  const dir = await fs.promises.opendir(folder)
  assert.ok(dir instanceof fs.Dir)
  assert.equal(dir.constructor, fs.Dir)
  assert.equal(path.resolve(dir.path), path.resolve(folder))
  const names = []
  for await (const entry of dir) {
    assert.equal(entry.isFile(), true)
    names.push(entry.name)
  }
  assert.deepEqual(names, ['note.txt'])
  assert.throws(() => dir.readSync(), { code: 'ERR_DIR_CLOSED' })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
