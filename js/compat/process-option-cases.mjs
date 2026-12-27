// Worker 只执行固定脚本。主动发出的警告由子会话自己处理，不读取宿主日志或环境。
async function workerWarnings(require) {
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  const source = `
    const { parentPort } = require('node:worker_threads')
    const assert = require('node:assert/strict')
    const keys = ['noDeprecation', 'throwDeprecation', 'traceDeprecation', 'traceProcessWarnings']
    const enabled = keys.filter(key => Object.hasOwn(process, key))
    for (const key of enabled) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(process, key), {
        value: true, enumerable: true, configurable: true, writable: false,
      })
      assert.equal(Reflect.set(process, key, false), false)
    }
    let output = ''
    process.stderr.write = (chunk, encoding, done) => {
      output += chunk
      if (typeof encoding === 'function') encoding()
      else if (done) done()
      return true
    }
    const notices = []
    process.on('warning', warning => notices.push(warning.name))
    process.once('uncaughtException', error => notices.push('thrown:' + error.name))
    function warningSource() {
      process.emitWarning('local-deprecation', { type: 'DeprecationWarning', code: 'TEST_DEPRECATION' })
      process.emitWarning('local-warning', { type: 'ExampleWarning', code: 'TEST_WARNING' })
    }
    warningSource()
    assert.deepEqual(notices, [])
    setImmediate(() => {
      const traces = output.split('\\n').filter(line => line.includes('at warningSource')).length
      for (const key of enabled) {
        assert.equal(delete process[key], true)
        assert.equal(Object.hasOwn(process, key), false)
      }
      parentPort.postMessage({ enabled, notices, traces, argv: process.execArgv })
    })
  `
  const ordinary = ['DeprecationWarning', 'ExampleWarning']
  async function observe(argv, env, enabled, notices, traces) {
    const options = { eval: true, execArgv: argv, env: { NODE_OPTIONS: env } }
    const worker = new Worker(source, options)
    const exited = once(worker, 'exit')
    const [actual] = await once(worker, 'message')
    assert.deepEqual(await exited, [0])
    assert.deepEqual(actual, { enabled, notices, traces, argv })
  }
  await observe(['--trace-warnings'], '', ['traceProcessWarnings'], ordinary, 2)
  await observe([], '--trace_deprecation', ['traceDeprecation'], ordinary, 1)
  await observe(['--throw-deprecation', '--no-warnings'], '', ['throwDeprecation'],
    ['thrown:DeprecationWarning', 'ExampleWarning'], 0)
  await observe(['--no-deprecation'], '--throw-deprecation',
    ['noDeprecation', 'throwDeprecation'], ['ExampleWarning'], 0)
  await observe(['--deprecation', '--no-trace-deprecation', '--no-throw-deprecation', '--no-trace-warnings'],
    '--no-deprecation --trace-deprecation --throw-deprecation --trace-warnings', [], ordinary, 0)
  return 'ok'
}

function reportProperties(require) {
  const assert = require('node:assert/strict')
  const report = process.report
  const settings = {
    directory: 'session', filename: 'example.json', compact: true, excludeNetwork: true, signal: 'SIGUSR2',
    reportOnFatalError: false, reportOnSignal: false, reportOnUncaughtException: true, excludeEnv: true,
  }
  assert.deepEqual(Object.keys(report), ['writeReport', 'getReport', ...Object.keys(settings)])
  const saved = {}
  try {
    for (const [key, value] of Object.entries(settings)) {
      const field = Object.getOwnPropertyDescriptor(report, key)
      assert.equal(field.enumerable, true)
      assert.equal(field.configurable, true)
      assert.equal(field.get.name, 'get ' + key)
      assert.equal(field.set.name, 'set ' + key)
      saved[key] = report[key]
      report[key] = value
      assert.equal(report[key], value)
      const label = key.startsWith('reportOn') ? 'trigger' : key
      assert.throws(() => { report[key] = 1 }, {
        code: 'ERR_INVALID_ARG_TYPE',
        message: 'The "' + label + '" argument must be of type ' + typeof value + '. Received type number (1)',
      })
    }
    assert.throws(() => { report.signal = 'UNKNOWN' }, { code: 'ERR_UNKNOWN_SIGNAL' })
    assert.throws(() => report.getReport(null), { code: 'ERR_INVALID_ARG_TYPE' })
    assert.throws(() => report.writeReport(1), { code: 'ERR_INVALID_ARG_TYPE' })
    const entry = report.getReport(new Error('sample'))
    assert.equal(entry.header.processId, process.pid)
    assert.equal(entry.javascriptStack.message, 'Error: sample')
    assert.equal(Object.hasOwn(entry, 'environmentVariables'), false)
    assert.equal(Object.hasOwn(entry.header, 'networkInterfaces'), false)
  } finally {
    Object.assign(report, saved)
  }
  return 'ok'
}

// 只写本用例创建的目录。写入前后各输出标记，让控制器逐字核对成功和失败的提示顺序。
async function reportFiles() {
  const assert = require('node:assert/strict')
  const fs = require('node:fs/promises')
  const path = require('node:path')
  const cwd = process.cwd()
  const { directory, filename, compact, excludeNetwork, excludeEnv } = process.report
  const base = path.resolve('report-work')
  await fs.mkdir(base)
  try {
    process.chdir(base)
    assert.equal(process.cwd(), base)
    await fs.mkdir('out')
    Object.assign(process.report, {
      directory: 'out', filename: 'configured.json', compact: true, excludeNetwork: true, excludeEnv: true,
    })
    process.stderr.write('before')
    assert.equal(process.report.writeReport(new Error('configured')), 'configured.json')
    process.stderr.write('after')
    const first = JSON.parse(await fs.readFile('out/configured.json', 'utf8'))
    assert.equal(first.header.filename, 'configured.json')
    assert.equal(first.header.cwd, base)
    assert.equal(first.header.trigger, 'API')
    assert.equal(first.javascriptStack.message, 'Error: configured')
    assert.equal(Object.hasOwn(first, 'environmentVariables'), false)
    assert.equal(Object.hasOwn(first.header, 'networkInterfaces'), false)
    assert.equal(process.report.writeReport('explicit.json', new Error('explicit')), 'explicit.json')
    const second = JSON.parse(await fs.readFile('out/explicit.json', 'utf8'))
    assert.equal(second.header.filename, 'explicit.json')
    assert.equal(second.javascriptStack.message, 'Error: explicit')
    process.report.directory = 'missing'
    assert.equal(process.report.writeReport('not-created.json'), '')
    process.report.directory = ''
    assert.equal(process.report.writeReport('out'), '')
    assert.equal(process.report.writeReport('out/explicit.json/child'), '')
    process.stderr.write('done')
    assert.deepEqual((await fs.readdir('out')).sort(), ['configured.json', 'explicit.json'])
    return 'ok'
  } finally {
    Object.assign(process.report, { directory, filename, compact, excludeNetwork, excludeEnv })
    process.chdir(cwd)
    await fs.rm(base, { recursive: true, force: true })
  }
}

function finalization(require) {
  const assert = require('node:assert/strict')
  const api = process.finalization
  assert.deepEqual(Object.keys(api), ['register', 'registerBeforeExit', 'unregister'])
  for (const [name, event] of [['register', 'exit'], ['registerBeforeExit', 'beforeExit']]) {
    const register = api[name]
    assert.equal(register.name, name)
    assert.equal(register.length, 2)
    assert.equal(typeof register.prototype, 'object')
    const fail = () => assert.fail('cancelled registration')
    assert.throws(() => register([], fail), { code: 'ERR_INVALID_ARG_TYPE' })
    const count = process.listenerCount(event)
    const target = () => {}
    const cancel = register(target, fail)
    const other = register(target, fail)
    assert.equal(process.listenerCount(event), count + 1)
    assert.equal(cancel.name, 'unregister')
    cancel()
    cancel()
    assert.equal(process.listenerCount(event), count + 1)
    assert.equal(api.unregister(target), undefined)
    assert.equal(process.listenerCount(event), count)
    other()
  }
  return 'ok'
}

export function processOptionCases() {
  function sample(name, run, prefix, fields, mode = 'default') {
    const id = 'behavior/source-process-' + name
    const sourceVerificationTypes = {}
    for (const [type, names] of Object.entries(fields)) {
      for (const key of names.split(' ')) sourceVerificationTypes['node:process.' + prefix + key] = type
    }
    return {
      id, category: 'behavior', mode, filename: id + '.cjs',
      modules: run === workerWarnings ? ['node:process', 'node:worker_threads'] : ['node:process'],
      apis: Object.keys(sourceVerificationTypes), sourceVerificationTypes,
      source: 'return await (' + run.toString() + ')(require)',
    }
  }
  return [
    sample('warning-options', workerWarnings, '', {
      value: 'noDeprecation throwDeprecation traceDeprecation traceProcessWarnings',
    }),
    sample('report', reportProperties, 'report.', {
      setter: 'directory filename compact excludeEnv reportOnUncaughtException',
      getter: 'signal reportOnFatalError reportOnSignal',
      call: 'getReport',
      error: 'writeReport',
    }, 'memory'),
    sample('finalization', finalization, 'finalization.', {
      call: 'register registerBeforeExit unregister',
    }),
    sample('report-files', reportFiles, 'report.', {
      call: 'writeReport', setter: 'directory filename compact excludeEnv',
    }, 'memory'),
    sample('report-directory', reportFiles, 'report.', {
      call: 'writeReport', setter: 'directory filename compact excludeEnv',
    }, 'files'),
  ]
}

export const processOptionDeclarations = Object.fromEntries(
  processOptionCases().map(item => [item.id, item.sourceVerificationTypes]),
)
