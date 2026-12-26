// 在独占目录中访问真实文件、目录链接和末级文件链接。拒绝样本继续单独检查错误路径。
export function linkCases() {
  const verificationTypes = {
    'node:fs.promises.access': 'call',
    'node:fs.promises.lstat': 'call',
    'node:fs.promises.open': 'call',
    'node:fs.promises.readdir': 'call',
    'node:fs.promises.realpath': 'call',
    'node:fs.promises.stat': 'call',
    'node:fs.statSync': 'call',
  }
  const apis = Object.keys(verificationTypes)
  const contents = 'linked file\n'
  return [{
    id: 'behavior/relative-links', filename: 'behavior/relative-links.cjs',
    category: 'behavior', mode: 'links', modules: ['node:fs', 'node:path'],
    apis, verifiedApis: apis, verificationTypes,
    fixtures: [{ path: 'my dir/note', base64: Buffer.from(contents).toString('base64') }],
    source: `
      const assert = require('node:assert/strict')
      const fs = require('node:fs')
      const path = require('node:path')
      const io = fs.promises
      const contents = ${JSON.stringify(contents)}
      await io.symlink('my dir', 'alias', 'dir')
      await io.symlink('note', 'my dir/link', 'file')

      const file = await io.lstat('my dir/note', { bigint: true })
      assert.equal(file.isFile(), true)
      assert.equal(file.size, BigInt(Buffer.byteLength(contents)))
      assert.equal((await io.lstat('alias')).isSymbolicLink(), true)
      assert.equal((await io.stat('alias')).isDirectory(), true)
      for (const directory of ['my dir', 'alias']) {
        const entries = await io.readdir(directory, { withFileTypes: true })
        assert.deepEqual(entries.map(item => item.name).sort(), ['link', 'note'])
        assert.equal(entries.find(item => item.name === 'link').isSymbolicLink(), true)
        assert.equal(entries.find(item => item.name === 'note').isFile(), true)
        for (const name of ['note', 'link']) {
          const target = directory + '/' + name
          assert.equal(await io.access(target, fs.constants.R_OK | fs.constants.W_OK), undefined)
          assert.equal((await io.lstat(target)).isSymbolicLink(), name === 'link')
          assert.equal(await io.realpath(target), path.resolve('my dir/note'))
          const stat = await io.stat(target, { bigint: true })
          const sync = fs.statSync(target, { bigint: true })
          for (const result of [stat, sync]) {
            assert.equal(result.isFile(), true)
            assert.equal(result.dev, file.dev)
            assert.equal(result.ino, file.ino)
            assert.equal(result.size, file.size)
          }
          const handle = await io.open(target, 'r')
          try {
            assert.equal(await handle.readFile('utf8'), contents)
          } finally {
            await handle.close()
          }
        }
      }
      return 'ok'
    `,
  }]
}
