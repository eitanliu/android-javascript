// 使用显式发行信息、独立脚本命令或本应用资源授权。选项用例不修改默认会话的反射快照。
const releaseMetadata = `
  const assert = require('node:assert/strict')
  const node = require('node:process')
  const { version, versions, release } = await import('node:process')
  assert.equal(release, node.release)
  assert.equal(version, 'v' + versions.node)
  assert.equal(release.name, 'node')
  assert.ok(release.lts.length > 0)
  const url = 'https://nodejs.org/download/release/' + version + '/node-' + version
  assert.equal(release.sourceUrl, url + '.tar.gz')
  assert.equal(release.headersUrl, url + '-headers.tar.gz')
  for (const key of ['lts', 'sourceUrl', 'headersUrl']) {
    const descriptor = Object.getOwnPropertyDescriptor(release, key)
    assert.ok(descriptor.enumerable && descriptor.configurable && !descriptor.writable)
  }
  return { version, lts: release.lts, sourceUrl: release.sourceUrl, headersUrl: release.headersUrl }
`

// 第一条警告不注册监听器，必须由 --no-warnings 阻止默认输出。第二条仍应触发 warning 事件。
const warnings = `
  const descriptor = Object.getOwnPropertyDescriptor(process, 'noProcessWarnings')
  process.emitWarning('automatic warning')
  process.nextTick(() => {
    process.once('warning', warning => {
      process.stdout.write(JSON.stringify({
        enabled: process.noProcessWarnings,
        argument: process.execArgv.includes('--no-warnings'),
        writable: descriptor?.writable,
        code: warning.code,
        message: warning.message,
      }))
    })
    process.emitWarning('observed warning', { code: 'OPTION_PROBE' })
  })
`

// 由真正的 CommonJS 主模块和它加载的子模块观察身份、缓存及加载前后状态。
const main = `
  const entry = process.mainModule
  const loading = entry.loaded
  const child = require('./process-child.cjs')
  process.nextTick(() => {
    process.stdout.write(JSON.stringify({
      direct: entry === module && entry === require.main,
      cached: require.cache[__filename] === entry,
      filename: entry.filename === __filename && process.argv[1] === __filename,
      child: child === entry && entry.children.includes(require.cache[require.resolve('./process-child.cjs')]),
      id: entry.id, loading, loaded: entry.loaded,
    }))
  })
`

function fixture(path, source) {
  return { path, base64: Buffer.from(source).toString('base64') }
}

function example(name, mode, verificationTypes, source, fixtures = []) {
  const apis = Object.keys(verificationTypes)
  return {
    id: 'behavior/' + name, category: 'behavior', filename: 'behavior/' + name + '.cjs',
    mode, source, fixtures, modules: [...new Set(apis.map(id => id.split('.')[0]))],
    apis, verifiedApis: apis, verificationTypes,
  }
}

function command(args, expected) {
  return `
    const assert = require('node:assert/strict')
    const { spawnSync } = require('node:child_process')
    const child = spawnSync(process.execPath, ${JSON.stringify(args)}, { encoding: 'utf8', env: {} })
    if (child.error) throw child.error
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stderr, '')
    const observed = JSON.parse(child.stdout)
    assert.deepEqual(observed, ${JSON.stringify(expected)})
    return observed
  `
}

const probe = fixture('process-probe.cjs', `
  process.stdout.write('stdout:' + process.argv[2] + ':完成')
  process.stderr.write('stderr:' + process.argv[2])
`)

const observeChild = `
  const assert = require('node:assert/strict')
  const cp = require('node:child_process')
  const events = []
  function observe(child) {
    assert.ok(child instanceof cp.ChildProcess)
    assert.ok(Number.isInteger(child.pid) && child.pid > 0)
    child.once('spawn', () => events.push('spawn'))
    child.once('exit', (code, signal) => events.push(['exit', code, signal]))
    child.once('close', (code, signal) => events.push(['close', code, signal]))
  }
  function verify(child, label, stdout, stderr) {
    assert.equal(child.exitCode, 0)
    assert.equal(child.signalCode, null)
    assert.deepEqual(events, ['spawn', ['exit', 0, null], ['close', 0, null]])
    assert.equal(stdout.toString(), 'stdout:' + label + ':完成')
    assert.equal(stderr.toString(), 'stderr:' + label)
    return { events, stdout: stdout.toString(), stderr: stderr.toString() }
  }
`

const spawnInstance = observeChild + `
  const child = new cp.ChildProcess()
  const argv = [process.execPath, 'process-probe.cjs', 'spawn']
  const status = child.spawn({ file: process.execPath, args: argv, env: {}, envPairs: [], stdio: 'pipe' })
  assert.equal(status, 0)
  assert.equal(child.spawnfile, process.execPath)
  assert.deepEqual(child.spawnargs, argv)
  observe(child)
  const stdout = []
  const stderr = []
  child.stdout.on('data', bytes => stdout.push(bytes))
  child.stderr.on('data', bytes => stderr.push(bytes))
  const closed = require('node:events').once(child, 'close')
  child.stdin.end()
  await closed
  return verify(child, 'spawn', Buffer.concat(stdout), Buffer.concat(stderr))
`

// exec 在原生端只用当前 Node 所在目录查找程序，Android 按完整参数匹配后直接运行同一脚本。
function promisifiedCommand(method) {
  const shell = method === 'exec'
  const invocation = shell
    ? "run('node process-probe.cjs exec', { env: { PATH: require('node:path').dirname(process.execPath) } })"
    : "run(process.execPath, ['process-probe.cjs', 'execFile'], { encoding: 'buffer', env: {} })"
  const key = 'node:child_process.' + method + '[Symbol.for("nodejs.util.promisify.custom")]'
  return example(shell ? 'process-promisified-exec' : 'process-promisified-exec-file', 'script-command', {
    [key]: 'call',
  }, observeChild + `
    const { promisify } = require('node:util')
    const run = cp.${method}[promisify.custom]
    assert.equal(run, promisify(cp.${method}))
    const pending = ${invocation}
    const child = pending.child
    observe(child)
    const { stdout, stderr } = await pending
    assert.equal(pending.child, child)
    assert.equal(Buffer.isBuffer(stdout), ${!shell})
    assert.equal(Buffer.isBuffer(stderr), ${!shell})
    return verify(child, '${method}', stdout, stderr)
  `, [probe])
}

// 采样区间只约束各端自己的计数，原生执行线程与 Android 应用主线程不共享时钟。
function usageCase(method) {
  const thread = method === 'threadCpuUsage'
  const test = example(thread ? 'process-thread-cpu-usage' : 'process-cpu-usage',
    thread ? 'app-main-thread-cpu' : 'app-process-cpu', { ['node:process.' + method]: 'call' }, `
      const assert = require('node:assert/strict')
      const start = Object.freeze(process.${method}())
      const lower = process.${method}()
      const delta = process.${method}(start)
      const upper = process.${method}()
      for (const sample of [start, lower, delta, upper]) {
        assert.deepEqual(Object.keys(sample).sort(), ['system', 'user'])
        for (const value of Object.values(sample)) assert.ok(Number.isSafeInteger(value) && value >= 0)
      }
      function within(key) {
        const reconstructed = start[key] + delta[key]
        return start[key] <= lower[key] && lower[key] <= reconstructed && reconstructed <= upper[key]
      }
      const result = { user: within('user'), system: within('system') }
      assert.deepEqual(result, { user: true, system: true })
      return result
    `)
  test.measurement = {
    node: thread ? 'Node.js 脚本执行线程' : 'Node.js 参考进程',
    android: thread ? 'Android 宿主应用主线程' : 'Android 宿主应用进程',
    unit: 'microseconds',
  }
  return test
}

export function processModeCases() {
  return [
    example('process-node-release-metadata', 'node-release-metadata', {
      'node:process.release.lts': 'value',
      'node:process.release.sourceUrl': 'value',
      'node:process.release.headersUrl': 'value',
    }, releaseMetadata),
    example('process-script-no-warnings', 'script-command', {
      'node:process.noProcessWarnings': 'value',
      'node:process.emitWarning': 'event',
    }, command(['--no-warnings', 'process-warnings.cjs'], {
      enabled: true, argument: true, writable: false, code: 'OPTION_PROBE', message: 'observed warning',
    }), [fixture('process-warnings.cjs', warnings)]),
    example('process-commonjs-entry', 'script-command', {
      'node:process.mainModule': 'value',
    }, command(['process-main.cjs'], {
      direct: true, cached: true, filename: true, child: true, id: '.', loading: false, loaded: true,
    }), [
      fixture('process-main.cjs', main),
      fixture('process-child.cjs', 'module.exports = process.mainModule === require.main && module.parent'),
    ]),
    example('process-child-spawn', 'script-command', {
      'node:child_process.ChildProcess.prototype.spawn': 'call',
    }, spawnInstance, [probe]),
    promisifiedCommand('exec'),
    promisifiedCommand('execFile'),
    usageCase('cpuUsage'),
    usageCase('threadCpuUsage'),
  ]
}
