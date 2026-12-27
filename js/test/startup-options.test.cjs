const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 脚本命令仅消费宿主提供的警告开关。环境值不会混入命令行，显式参数优先。
test('warningOptionsForScriptCommands', async t => {
  for (const [text, argv, silent] of [
    ['--no-warnings', [], true],
    ['"--no_warnings"', [], true],
    ['--warnings --no-warnings', [], true],
    ['--no-warnings', ['--warnings'], false],
    ['--warnings', ['--no-warnings'], true],
  ]) {
    const out = []
    const errors = []
    const run = await sandbox({
      'main.cjs': `
        process.env.NODE_OPTIONS = '--warnings'
        process.emitWarning('startup')
        process.stdout.write(JSON.stringify([process.execArgv, process.noProcessWarnings === true]))
      `,
    }, {
      command: () => ({ args: [...argv, 'main.cjs'], env: { NODE_OPTIONS: text }, cwd: '/' }),
      stdout: data => { out.push(Buffer.from(data, 'base64')) },
      stderr: data => { errors.push(Buffer.from(data, 'base64')) },
    }, { scriptCommand: true })
    t.after(run.close)
    assert.equal(await run('return await startCommand()', true), '0')
    assert.deepEqual(JSON.parse(Buffer.concat(out).toString()), [argv, silent])
    assert.equal(Buffer.concat(errors).toString().includes('startup'), !silent)
  }
})

// 环境变量不能启用模块预加载、调试或其他引擎选项。
test('scriptEnvironmentRejectsUnsupportedFlags', async t => {
  for (const text of ['--require=./other.cjs', '--no-warnings --inspect', '--experimental-stream-iter']) {
    const errors = []
    const run = await sandbox({ 'main.cjs': "throw Error('entry ran')", 'other.cjs': "throw Error('preload ran')" }, {
      command: () => ({ args: ['main.cjs'], env: { NODE_OPTIONS: text }, cwd: '/' }),
      stderr: data => { errors.push(Buffer.from(data, 'base64')) },
    }, { scriptCommand: true })
    t.after(run.close)
    assert.equal(await run('return await startCommand()', true), '9')
    assert.match(Buffer.concat(errors).toString(), /is not allowed in NODE_OPTIONS/)
  }
})
