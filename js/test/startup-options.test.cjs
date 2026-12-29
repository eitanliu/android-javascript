const assert = require('node:assert/strict')
const { test } = require('node:test')
const sandbox = require('./sandbox.cjs')

// 仅用当前命令会话的参数和环境。正反选项按顺序覆盖，公开参数数组后改写不改变启动状态。
test('scriptCommandDeprecationAndTraceOptions', async t => {
  for (const [environment, argv, expected] of [
    ['--no-deprecation --trace-deprecation', ['--deprecation'], ['traceDeprecation']],
    ['--trace-warnings', ['--no_trace_warnings', '--throw-deprecation'], ['throwDeprecation']],
    ['--throw-deprecation', ['--no-throw-deprecation', '--trace-warnings', '--no-deprecation'],
      ['noDeprecation', 'traceProcessWarnings']],
  ]) {
    const output = []
    const run = await sandbox({
      'settings.cjs': `
        const flags = ['noDeprecation', 'throwDeprecation', 'traceDeprecation', 'traceProcessWarnings']
        const original = process.execArgv.slice()
        process.execArgv.length = 0
        process.stdout.write(JSON.stringify([original, flags.filter(key => process[key] === true)]))
      `,
    }, {
      command: () => ({ args: [...argv, 'settings.cjs'], env: { NODE_OPTIONS: environment }, cwd: '/' }),
      stdout: data => { output.push(Buffer.from(data, 'base64')) },
    }, { scriptCommand: true })
    t.after(run.close)
    assert.equal(await run('return await startCommand()', true), '0')
    assert.deepEqual(JSON.parse(Buffer.concat(output).toString()), [argv, expected])
  }
})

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
