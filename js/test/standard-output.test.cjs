const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 内存卷的数字句柄继续指向原文件。逻辑标准流不访问 /dev 文件，也不因修改公开 fd 属性而重定向。
test('standardOutputDoesNotCollideWithFileDescriptors', async t => {
  const run = await sandbox({}, {}, { memoryFileSystem: true })
  t.after(run.close)
  const result = await run(`
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    const fd = fs.openSync('data', 'w+')
    try {
      assert.ok(fd > 2)
      const stdout = process.stdout
      const prior = stdout.write
      const messages = []
      try {
        stdout.fd = fd
        stdout.write = bytes => messages.push(bytes)
        const view = Uint8Array.of(1, 0, 255, 2).subarray(1, 3)
        assert.equal(fs.writeSync(1, view), 2)
        view.fill(7)
        assert.equal(fs.writeSync(fd, 'file'), 4)
        assert.deepEqual([...Buffer.concat(messages)], [0, 255])
      } finally {
        stdout.fd = 1
        stdout.write = prior
      }
    } finally {
      fs.closeSync(fd)
    }
    assert.equal(fs.readFileSync('data', 'utf8'), 'file')
    assert.equal(fs.readFileSync('/dev/stdout').length, 0)
    return 'ok'
  `, true)
  assert.equal(result, 'ok')
})

// 子会话同步写、流写和向量回调共用各自的输出队列，不创建宿主文件句柄。
test('scriptCommandWritesThroughLogicalDescriptors', async t => {
  for (const memoryFileSystem of [false, true]) {
    const stdout = []
    const stderr = []
    const run = await sandbox({
      'main.cjs': `
        const fs = require('node:fs')
        const assert = require('node:assert/strict')
        assert.deepEqual([process.stdin.fd, process.stdout.fd, process.stderr.fd], [0, 1, 2])
        const bytes = Buffer.from([1, 2, 3, 4])
        assert.equal(fs.writeSync(1, bytes, 1, 2), 2)
        bytes.fill(0)
        process.stdout.write(Buffer.from([5]))
        const parts = [Uint8Array.of(6), Buffer.of(7)]
        fs.writev(1, parts, (error, written, actual) => {
          assert.ifError(error)
          assert.equal(written, 2)
          assert.equal(actual, parts)
          assert.equal(fs.writeSync(2, '尾'), 3)
        })
      `,
    }, {
      command: () => ({ args: ['main.cjs'], cwd: '/', env: {} }),
      stdout: data => { stdout.push(Buffer.from(data, 'base64')) },
      stderr: data => { stderr.push(Buffer.from(data, 'base64')) },
    }, { memoryFileSystem, scriptCommand: true })
    t.after(run.close)
    assert.equal(await run('return await startCommand()', true), '0')
    assert.deepEqual([...Buffer.concat(stdout)], [2, 3, 5, 6, 7])
    assert.equal(Buffer.concat(stderr).toString(), '尾')
  }
})

// 正常或非零退出仅保证已经报告成功的同步写。与它们无关、尚未结束的异步输出不能阻止退出。
test('explicitExitKeepsOnlySynchronousDeliveryBarrier', { timeout: 6000 }, async t => {
  for (const status of [0, 7]) {
    const stdout = []
    const stderr = []
    const run = await sandbox({
      'main.cjs': `
        const fs = require('node:fs')
        process.stdout.cork()
        for (let i = 0; i < 5; i++) {
          fs.writeSync(1, 'b' + i)
          fs.writevSync(2, [Buffer.from('e'), Buffer.from(String(i))])
        }
        process.stderr.write('pending')
        process.exit(${status})
      `,
    }, {
      command: () => ({ args: ['main.cjs'], cwd: '/', env: {} }),
      stdout: async bytes => {
        await new Promise(resolve => setTimeout(resolve, 3))
        stdout.push(Buffer.from(bytes, 'base64').toString())
      },
      stderr: async bytes => {
        const value = Buffer.from(bytes, 'base64').toString()
        if (value === 'pending') return new Promise(() => {})
        await new Promise(resolve => setTimeout(resolve, 2))
        stderr.push(value)
      },
    }, { scriptCommand: true })
    t.after(run.close)
    await assert.rejects(run('return await startCommand()', true), { exitCode: status })
    assert.equal(stdout.join(''), 'b0b1b2b3b4')
    assert.equal(stderr.join(''), 'e0e1e2e3e4')
  }
})

// 由标准输入回调触发的退出不能遗留拒绝，也不能在子会话结束前丢失已确认的输出队列。
test('standardInputCallbackCanExitAfterWriting', async t => {
  const output = []
  const chunks = [Buffer.of(33).toString('base64'), null]
  const run = await sandbox({
    'main.cjs': `
      const fs = require('node:fs')
      process.stdin.once('data', data => {
        fs.writeSync(1, data)
        fs.writeSync(1, 'finished')
        process.exit(7)
      })
    `,
  }, {
    command: () => ({ args: ['main.cjs'], cwd: '/', env: {} }),
    stdin: () => chunks.shift(),
    stdout: async value => {
      await new Promise(resolve => setImmediate(resolve))
      output.push(Buffer.from(value, 'base64').toString())
    },
  }, { scriptCommand: true })
  t.after(run.close)
  await assert.rejects(run('return await startCommand()', true), { exitCode: 7 })
  assert.equal(output.join(''), '!finished')
})
