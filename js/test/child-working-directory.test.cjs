const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path').posix
const sandbox = require('./sandbox.cjs')

// 只接受当前用例的三个脚本目录。相对工作目录以父脚本的 cwd 为基准，不能提前抹去 .. 或改写绝对目录。
test('scriptChildResolvesParentWorkingDirectory', async t => {
  const files = {}
  for (const directory of ['project', 'project/sub', 'sibling']) {
    files[directory + '/probe.cjs'] = `
      const fs = require('node:fs')
      process.stdout.write(process.cwd() + ':' + fs.readFileSync('value.txt', 'utf8'))
    `
    files[directory + '/value.txt'] = directory
  }
  const launched = []
  const running = new Map()
  async function childTransport(id, operation, command) {
    if (operation === 'start') {
      assert.equal(command.file, '/android-javascript')
      assert.deepEqual(command.args, ['probe.cjs'])
      assert.deepEqual(command.env, {})
      assert.deepEqual(command.stdio, ['pipe', 'pipe', 'pipe'])
      launched.push([command.cwd, command.parentCwd])
      if (command.cwd === '') throw Error('ENOENT')
      const cwd = path.resolve(command.parentCwd ?? '/', command.cwd)
      if (!['/project', '/project/sub', '/sibling'].includes(cwd)) throw Error('EACCES')
      const state = { stdout: [], stderr: [] }
      const child = await sandbox(files, {
        command: () => ({ ...command, cwd }),
        stdin: () => null,
        stdout: value => { state.stdout.push(value) },
        stderr: value => { state.stderr.push(value) },
      }, { memoryFileSystem: true, scriptCommand: true })
      t.after(child.close)
      state.status = child('return await startCommand()', true).then(Number)
      running.set(id, state)
      return null
    }
    const state = running.get(command)
    if (operation === 'stdin') return null
    if (operation === 'wait') return state.status
    if (operation === 'stdout' || operation === 'stderr') {
      await state.status
      return state[operation].shift() ?? null
    }
    if (operation === 'release') {
      running.delete(command)
      return null
    }
    throw Error('Unexpected operation ' + operation)
  }
  const run = await sandbox(files, {}, { memoryFileSystem: true, childProcesses: true, childTransport })
  t.after(run.close)
  const result = await run(`
    const { spawnSync } = require('node:child_process')
    const { pathToFileURL } = require('node:url')
    process.chdir('/project')
    const rows = []
    for (const cwd of [undefined, './sub', Buffer.from('sub'), '../sibling', '/sibling', pathToFileURL('/project/sub')]) {
      const child = spawnSync(process.execPath, ['probe.cjs'], { cwd, encoding: 'utf8', env: {} })
      if (child.error) throw child.error
      if (child.status !== 0) throw Error(child.stderr)
      rows.push(child.stdout)
    }
    const missing = spawnSync(process.execPath, ['probe.cjs'], { cwd: '', env: {} })
    require('node:assert/strict').equal(missing.error.code, 'ENOENT')
    return JSON.stringify([process.cwd(), rows])
  `, true)
  assert.deepEqual(JSON.parse(result), ['/project', [
    '/project:project', '/project/sub:project/sub', '/project/sub:project/sub',
    '/sibling:sibling', '/sibling:sibling', '/project/sub:project/sub',
  ]])
  assert.deepEqual(launched, [
    ['/project', undefined], ['./sub', '/project'], ['sub', '/project'], ['../sibling', '/project'],
    ['/sibling', undefined], ['/project/sub', undefined], ['', undefined],
  ])
  assert.equal(running.size, 0)
})
