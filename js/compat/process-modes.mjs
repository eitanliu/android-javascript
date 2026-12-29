import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

// 使用显式发行信息、独立脚本命令或本应用资源授权。选项用例不修改默认会话的反射快照。
const releaseMetadata = `
  const assert = require('node:assert/strict')
  const node = require('node:process')
  const { version, versions, release } = await import('node:process')
  const namespace = await import('process')
  assert.equal(namespace.default, node)
  assert.equal(namespace.release, release)
  assert.equal(namespace.versions, versions)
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
    assert.equal(Reflect.set(release, key, 'replacement'), false)
    assert.equal(release[key], descriptor.value)
  }
  // 子线程读取同一构建版本的元数据，不继承父线程在本地覆盖的发行字段。
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  const baseline = { ...release }
  Object.defineProperty(release, 'lts', { value: 'session-only' })
  try {
    const worker = new Worker("require('node:worker_threads').parentPort.postMessage(process.release)", {
      eval: true, execArgv: [],
    })
    const exited = once(worker, 'exit')
    assert.deepEqual(await once(worker, 'message'), [baseline])
    assert.deepEqual(await exited, [0])
  } finally {
    Object.defineProperty(release, 'lts', { value: baseline.lts })
  }
  return { version, lts: release.lts, sourceUrl: release.sourceUrl, headersUrl: release.headersUrl }
`

// 第一条警告不注册监听器，必须由 --no-warnings 阻止默认输出。第二条仍应触发 warning 事件。
const warnings = `
  const descriptor = Object.getOwnPropertyDescriptor(process, 'noProcessWarnings')
  const enabled = process.noProcessWarnings
  delete process.noProcessWarnings
  process.emitWarning('automatic warning')
  process.nextTick(() => {
    process.once('warning', warning => {
      process.stdout.write(JSON.stringify({
        enabled, deleted: !Object.hasOwn(process, 'noProcessWarnings'),
        argument: process.execArgv.includes('--no-warnings'),
        writable: descriptor?.writable,
        code: warning.code,
        message: warning.message,
      }))
    })
    process.emitWarning('observed warning', { code: 'OPTION_PROBE' })
  })
`

// 启动选项和公开属性彼此独立。子线程继承启动参数，只有显式 execArgv 会替换默认值。
const silentSession = `
  const assert = require('node:assert/strict')
  const { once } = require('node:events')
  const { Worker } = require('node:worker_threads')
  const { syncBuiltinESMExports } = require('node:module')
  const ns = await import('node:process')
  assert.equal(ns.default, process)
  assert.equal(ns.noProcessWarnings, true)
  assert.deepEqual(process.execArgv, ['--no-warnings'])
  assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'noProcessWarnings'), {
    value: true, enumerable: true, writable: false, configurable: true,
  })
  assert.equal(Reflect.set(process, 'noProcessWarnings', false), false)
  assert.equal(delete process.noProcessWarnings, true)
  assert.equal(ns.default.noProcessWarnings, undefined)
  assert.equal(ns.noProcessWarnings, true)
  syncBuiltinESMExports()
  assert.equal(ns.noProcessWarnings, undefined)
  const received = once(process, 'warning')
  process.emitWarning('recorded', { code: 'SESSION_WARNING' })
  const [warning] = await received
  assert.equal(warning.code, 'SESSION_WARNING')
  const source = "require('node:worker_threads').parentPort.postMessage([process.execArgv, Object.hasOwn(process, 'noProcessWarnings'), process.noProcessWarnings === true])"
  async function observe(execArgv, expected, quiet, env) {
    const worker = new Worker(source, { eval: true, execArgv, env })
    const exited = once(worker, 'exit')
    const [actual] = await once(worker, 'message')
    assert.deepEqual(await exited, [0])
    assert.deepEqual(actual, [expected, quiet, quiet])
    return actual
  }
  process.execArgv.push('--trace-warnings')
  const repeated = ['--trace-warnings', '--no-warnings', '--no-warnings']
  const reset = ['--no-warnings', '--warnings']
  const resetValue = ['--no-warnings', '--warnings=false']
  const env = { NODE_OPTIONS: '--no_warnings' }
  assert.throws(() => new Worker(source, { eval: true, env: { NODE_OPTIONS: '--unknown-review-option' } }), {
    code: 'ERR_WORKER_INVALID_EXEC_ARGV',
  })
  return [
    await observe(undefined, ['--no-warnings'], true),
    await observe([], [], false),
    await observe(repeated, repeated, true),
    await observe(reset, reset, false),
    await observe(resetValue, resetValue, false),
    await observe([], [], true, env),
    await observe(['--warnings'], ['--warnings'], false, env),
    await observe([], [], false, { NODE_OPTIONS: '--no-warnings --warnings' }),
  ]
`

// 真实入口的 process.mainModule 可被替换或删除；已创建的局部 require.main 不随之改变。
const commonJsState = `
  const assert = require('node:assert/strict')
  const { createRequire, runMain, syncBuiltinESMExports } = require('node:module')
  const { resolve } = require('node:path')
  const file = resolve('process-entry.cjs')
  const load = createRequire(file)
  const initial = process.mainModule
  runMain(file)
  const entry = load.cache[file]
  const local = entry.exports.local
  assert.equal(load.main, initial)
  assert.equal(entry, process.mainModule)
  assert.equal(entry.parent, null)
  assert.equal(entry.loaded, true)
  assert.equal(entry.id, '.')
  assert.equal(entry.require.main, entry)
  assert.equal(local.main, entry)
  for (const [object, name] of [[process, 'mainModule'], [local, 'main']]) {
    const descriptor = Object.getOwnPropertyDescriptor(object, name)
    assert.ok(descriptor.writable && descriptor.enumerable && descriptor.configurable)
  }
  const ns = await import('node:process')
  assert.equal(ns.mainModule, entry)
  const replacement = { id: 'replacement' }
  process.mainModule = replacement
  assert.equal(local.main, entry)
  assert.equal(entry.require.main, entry)
  assert.equal(createRequire(file).main, replacement)
  assert.equal(local('./process-observer.cjs'), replacement)
  assert.equal(ns.default.mainModule, replacement)
  assert.equal(ns.mainModule, entry)
  syncBuiltinESMExports()
  assert.equal(ns.mainModule, replacement)
  runMain(file)
  assert.equal(process.mainModule, replacement)
  assert.equal(delete process.mainModule, true)
  assert.equal(createRequire(file).main, undefined)
  assert.equal(local.main, entry)
  assert.equal(Reflect.set(local, 'main', null), true)
  assert.equal(delete local.main, true)
  assert.equal(Object.hasOwn(local, 'main'), false)
  const failed = resolve('process-failed.cjs')
  assert.throws(() => runMain(failed), /entry failure/)
  assert.equal(process.mainModule.filename, failed)
  assert.equal(process.mainModule.loaded, false)
  assert.equal(load.cache[failed], undefined)
  return 'ok'
`

// 真实 ESM 入口没有 CommonJS 主模块，随后加载 CJS 入口会改变默认导出，但不扩大已创建的命名空间。
const entryTransition = `
  const assert = require('node:assert/strict')
  const { runMain, syncBuiltinESMExports } = require('node:module')
  const { resolve } = require('node:path')
  const ready = Promise.withResolvers()
  globalThis.reportEntry = ready.resolve
  try {
    await runMain(resolve('entry.mjs'))
    const observed = await ready.promise
    assert.deepEqual(observed, [true, false, false, false, false, false])
    const ns = await import('node:process')
    runMain(resolve('entry.cjs'))
    const entry = process.mainModule
    assert.equal(entry.id, '.')
    assert.equal(entry.exports.direct, true)
    assert.equal(entry.exports.loaded, false)
    assert.equal(entry.loaded, true)
    assert.equal(ns.default.mainModule, entry)
    syncBuiltinESMExports()
    assert.equal(Object.hasOwn(ns, 'mainModule'), false)
    return { observed, cjs: entry.id }
  } finally {
    delete globalThis.reportEntry
  }
`

const workerEntry = `
  const assert = require('node:assert/strict')
  const { Worker } = require('node:worker_threads')
  const { once } = require('node:events')
  const code = "const { parentPort } = require('node:worker_threads');" +
    "import('node:process').then(ns => parentPort.postMessage(['mainModule','noProcessWarnings'].map(key => " +
    "[Object.hasOwn(process,key),Object.hasOwn(ns,key),typeof ns[key]])))"
  const results = []
  for (const execArgv of [[], ['--no-warnings'], ['--no-warnings', '--warnings=false']]) {
    const worker = new Worker(code, { eval: true, execArgv })
    const exited = once(worker, 'exit')
    const [values] = await once(worker, 'message')
    assert.deepEqual(await exited, [0])
    const quiet = execArgv.length === 1
    assert.deepEqual(values, [[false, false, 'undefined'], [quiet, quiet, quiet ? 'boolean' : 'undefined']])
    results.push(values)
  }
  return results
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
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  assert.deepEqual([process.stdin.fd, process.stdout.fd, process.stderr.fd], [0, 1, 2])
  if (process.argv[2] === 'spawn') {
    process.stdin.once('data', input => {
      assert.equal(input.toString(), '!')
      for (let index = 0; index < 5; index++) {
        fs.writeSync(1, 'b' + index)
        fs.writevSync(2, [Buffer.from('e'), Buffer.from(String(index))])
      }
      process.exit(7)
    })
    process.stdin.resume()
  }
  const output = 'stdout:' + process.argv[2] + ':完成'
  fs.write(process.stdout.fd, output, (error, count, data) => {
    assert.ifError(error)
    assert.equal(count, Buffer.byteLength(output))
    assert.equal(data, output)
  })
  const diagnostic = 'stderr:' + process.argv[2]
  assert.equal(fs.writeSync(process.stderr.fd, diagnostic), diagnostic.length)
`)

// 原生端只写本用例的两条捕获管道；Android 端只写当前会话的 Writable。
async function standardDescriptors(require) {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const process = require('node:process')
  for (const [fd, name] of ['stdin', 'stdout', 'stderr'].entries()) {
    assert.equal(process[name].fd, fd)
    assert.deepEqual(Object.getOwnPropertyDescriptor(process[name], 'fd'), {
      value: fd, enumerable: true, writable: true, configurable: true,
    })
  }
  const output = process.stdout.fd
  const diagnostic = process.stderr.fd
  const bytes = Buffer.from('!abc?').subarray(1, 4)
  assert.equal(fs.writeSync(output, bytes, { offset: 1, length: 2 }), 2)
  assert.equal(fs.writevSync(diagnostic, [Buffer.from('d'), Buffer.from('e')]), 2)
  for (const [method, fd, payload, length] of [
    ['write', output, '中文', 6],
    ['writev', diagnostic, [bytes, Buffer.from('f')], 4],
  ]) {
    let returned = false
    const [count, data] = await new Promise((resolve, reject) => {
      const value = fs[method](fd, payload, (error, written, original) => {
        if (!returned) reject(Error('Synchronous write callback'))
        else if (error) reject(error)
        else resolve([written, original])
      })
      assert.equal(value, undefined)
      returned = true
    })
    assert.equal(count, length)
    assert.equal(data, payload)
  }
  assert.throws(() => fs.writeSync(diagnostic, 'no seek', 0), { code: 'ESPIPE', syscall: 'write' })
  const [error, count, original] = await new Promise(resolve => {
    fs.write(output, bytes, 0, 1, 0, (...args) => resolve(args))
  })
  assert.equal(error.code, 'ESPIPE')
  assert.equal(count, 0)
  assert.equal(original, bytes)
  return 'ok'
}

function descriptorCase(mode) {
  const test = example('process-fds-' + mode, mode, {
    'node:process.stdin': 'getter', 'node:process.stdout': 'getter', 'node:process.stderr': 'getter',
    'node:fs.writeSync': 'call', 'node:fs.writevSync': 'call', 'node:fs.write': 'call', 'node:fs.writev': 'call',
  }, 'return await (' + standardDescriptors.toString() + ')(require)')
  // 实例上的 fd 只属于资料表，不扩展默认反射分母。
  test.apis = [...test.apis, 'node:process.stdin.fd', 'node:process.stdout.fd', 'node:process.stderr.fd']
  return test
}

const observeChild = `
  const assert = require('node:assert/strict')
  const cp = require('node:child_process')
  let events
  function observe(child) {
    events = []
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
  async function collect(processChild) {
    observe(processChild)
    const stdout = []
    const stderr = []
    processChild.stdout.on('data', bytes => stdout.push(bytes))
    processChild.stderr.on('data', bytes => stderr.push(bytes))
    const closed = require('node:events').once(processChild, 'close')
    processChild.stdin.end()
    await closed
    return verify(processChild, 'spawn', Buffer.concat(stdout), Buffer.concat(stderr))
  }
  const result = await collect(child)
  const launched = cp.spawn(process.execPath, ['process-probe.cjs', 'spawn'], { env: {}, stdio: 'pipe' })
  assert.equal(launched.spawnfile, process.execPath)
  assert.deepEqual(launched.spawnargs, argv)
  assert.deepEqual(await collect(launched), result)
  const sync = cp.spawnSync(process.execPath, ['process-probe.cjs', 'spawn'], { env: {}, stdio: 'pipe' })
  assert.equal(sync.status, 0)
  assert.equal(sync.signal, null)
  assert.ok(Buffer.isBuffer(sync.stdout) && Buffer.isBuffer(sync.stderr))
  assert.equal(sync.stdout.toString(), result.stdout)
  assert.equal(sync.stderr.toString(), result.stderr)

  // 收到首块后通知同一脚本以非零值退出，close 时两条管道必须已交付所有同步写入。
  {
    const { once } = require('node:events')
    const early = cp.spawn(process.execPath, ['process-probe.cjs', 'spawn'], { env: {}, stdio: 'pipe' })
    observe(early)
    const parts = []
    const errors = []
    const closed = once(early, 'close')
    early.stdout.on('data', bytes => parts.push(bytes))
    early.stderr.on('data', bytes => errors.push(bytes))
    await once(early.stdout, 'data')
    early.stdin.end('!')
    assert.deepEqual(await closed, [7, null])
    assert.deepEqual(events, ['spawn', ['exit', 7, null], ['close', 7, null]])
    assert.equal(Buffer.concat(parts).toString(), result.stdout + 'b0b1b2b3b4')
    assert.equal(Buffer.concat(errors).toString(), result.stderr + 'e0e1e2e3e4')
  }

  // 只给本例自建的子进程包装 Worker。收到输出后脚本仍在等待标准输入，避免把自然退出当作停止成功。
  const cluster = require('node:cluster')
  const { once } = require('node:events')
  for (const operation of ['kill', 'destroy']) {
    const probe = cp.spawn(process.execPath, ['process-probe.cjs', 'spawn'], { env: {}, stdio: 'pipe' })
    const worker = new cluster.Worker({ process: probe, id: 1 })
    const closed = once(probe, 'close')
    const timer = setTimeout(() => probe.stdin.end(), 5000)
    try {
      const [first] = await once(probe.stdout, 'data')
      assert.ok(first.length > 0)
      assert.equal(probe.exitCode, null)
      assert.equal(probe.killed, false)
      assert.equal(worker[operation]('SIGTERM'), undefined)
      assert.equal(probe.killed, true)
      assert.deepEqual(await closed, [null, 'SIGTERM'])
      assert.equal(worker.isDead(), true)
      assert.equal(probe.signalCode, 'SIGTERM')
    } finally {
      clearTimeout(timer)
      probe.stdin.end()
    }
  }
  return result
`

function childSpawnCase() {
  const test = example('process-child-spawn', 'script-command', {
    'node:child_process.ChildProcess': 'constructor',
    'node:child_process.ChildProcess.prototype.spawn': 'call',
    'node:child_process.spawn': 'call',
    'node:child_process.spawnSync': 'call',
    'node:cluster.Worker': 'constructor',
    'node:cluster.Worker.prototype.kill': 'call',
    'node:cluster.Worker.prototype.destroy': 'call',
    'node:cluster.Worker.prototype.isDead': 'call',
  }, spawnInstance, [probe])
  // 这里只登记 ChildProcess 实例上的直接断言，不把 spawnSync 的同名结果或配置当作接收者字段。
  test.sourceVerificationTypes = {
    'node:child_process.ChildProcess.prototype.pid': 'value',
    'node:child_process.ChildProcess.prototype.spawnfile': 'value',
    'node:child_process.ChildProcess.prototype.spawnargs': 'value',
    'node:child_process.ChildProcess.prototype.exitCode': 'value',
    'node:child_process.ChildProcess.prototype.signalCode': 'value',
    'node:child_process.ChildProcess.prototype.killed': 'value',
  }
  test.apis = [...test.apis, ...Object.keys(test.sourceVerificationTypes)]
  return test
}

// exec 在原生端只用当前 Node 所在目录查找程序，Android 按完整参数匹配后直接运行同一脚本。
function promisifiedCommand(method) {
  const shell = method === 'exec'
  const args = shell
    ? "'node process-probe.cjs exec', { env: { PATH: require('node:path').dirname(process.execPath) } }"
    : "process.execPath, ['process-probe.cjs', 'execFile'], { encoding: 'buffer', env: {} }"
  const syncArgs = shell
    ? "'node process-probe.cjs exec', { env: { PATH: require('node:path').dirname(process.execPath) }, stdio: 'pipe', encoding: 'utf8' }"
    : "process.execPath, ['process-probe.cjs', 'execFile'], { env: {}, stdio: 'pipe' }"
  const key = 'node:child_process.' + method + '[Symbol.for("nodejs.util.promisify.custom")]'
  return example(shell ? 'process-promisified-exec' : 'process-promisified-exec-file', 'script-command', {
    [key]: 'call',
    ['node:child_process.' + method]: 'call',
    ['node:child_process.' + method + 'Sync']: 'call',
  }, observeChild + `
    const { promisify } = require('node:util')
    const run = cp.${method}[promisify.custom]
    assert.equal(run, promisify(cp.${method}))
    const pending = run(${args})
    const child = pending.child
    observe(child)
    const { stdout, stderr } = await pending
    assert.equal(pending.child, child)
    assert.equal(Buffer.isBuffer(stdout), ${!shell})
    assert.equal(Buffer.isBuffer(stderr), ${!shell})
    const result = verify(child, '${method}', stdout, stderr)
    // 直接调用回调入口，独立检查返回的 ChildProcess 与回调交付的两条输出。
    const completed = Promise.withResolvers()
    let calls = 0
    const direct = cp.${method}(${args}, (error, out, err) => {
      calls++
      if (error) completed.reject(error)
      else completed.resolve({ out, err })
    })
    observe(direct)
    assert.equal(calls, 0)
    const { out, err } = await completed.promise
    assert.equal(calls, 1)
    assert.equal(Buffer.isBuffer(out), ${!shell})
    assert.equal(Buffer.isBuffer(err), ${!shell})
    assert.deepEqual(verify(direct, '${method}', out, err), result)
    // 沿用同一条已授权的完整命令，管道收集诊断信息，避免写入控制器的标准错误。
    const sync = cp.${method}Sync(${syncArgs})
    assert.equal(Buffer.isBuffer(sync), ${!shell})
    assert.equal(sync.toString(), result.stdout)
    return result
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

const priorityMode = 'app-current-priority'
const priorityName = 'process-current-priority'

function currentPriorityCase() {
  const source = readFileSync(new URL('../../runtime/src/androidTest/assets/system-only/process-current-priority.js', import.meta.url), 'utf8')
  return {
    ...example(priorityName, priorityMode, { 'node:os.getPriority': 'call', 'node:os.setPriority': 'call' }, source),
    verifiedBranches: { 'node:os.setPriority': 'same-priority' },
    measurement: { node: '独立非特权进程的优先级原值', android: '独立测试服务主线程的优先级原值' },
  }
}

// 两端只接受已登记的固定用例。复核调用方的声明后重新从可信资源构造，避免转发外来代码和参数。
export function fixedPriorityCase(test) {
  if (test.mode !== priorityMode && test.id !== 'behavior/' + priorityName) return
  const fixed = currentPriorityCase()
  if (!isDeepStrictEqual(test, fixed)) throw Error('Expected the fixed current-priority case')
  return fixed
}

export function processModeCases() {
  const identity = ['setuid', 'seteuid', 'setgid', 'setegid'].map(name => 'node:process.' + name)
  const source = readFileSync(new URL('../../runtime/src/androidTest/assets/system-only/process-current-identity.js', import.meta.url), 'utf8')
  return [
    currentPriorityCase(),
    ...['default', 'memory'].map(descriptorCase),
    {
      ...example('process-current-identity', 'app-current-identity',
        Object.fromEntries(identity.map(name => [name, 'call'])), source),
      verifiedBranches: Object.fromEntries(identity.map(name => [name, 'same-identity'])),
      measurement: { node: '独立进程自身原值', android: '测试 APK 自身原值，匹配时不进入身份设置系统调用' },
    },
    {
      ...example('process-esm-to-commonjs', 'memory', {
        'node:process.mainModule': 'value', 'node:module.runMain': 'call', 'node:module.syncBuiltinESMExports': 'call',
      }, entryTransition, [
        fixture('child.mjs', 'export const childMain = import.meta.main'),
        fixture('entry.mjs', `
          import * as ns from 'node:process'
          import { childMain } from './child.mjs'
          globalThis.reportEntry([import.meta.main, childMain,
            Object.hasOwn(process, 'mainModule'), Object.hasOwn(ns, 'mainModule'),
            Object.hasOwn(process, 'noProcessWarnings'), Object.hasOwn(ns, 'noProcessWarnings')])
        `),
        fixture('entry.cjs', 'module.exports = { direct: require.main === module, loaded: module.loaded }'),
      ]),
      referenceEntry: 'module', referenceWarnings: 'default',
    },
    {
      ...example('process-worker-eval', 'no-warnings', {
        'node:process.noProcessWarnings': 'value', 'node:worker_threads.Worker': 'constructor',
      }, workerEntry),
      referenceEntry: 'eval',
    },
    example('process-no-warnings', 'no-warnings', {
      'node:process.noProcessWarnings': 'value',
      'node:process.execArgv': 'value',
      'node:process.emitWarning': 'event',
      'node:worker_threads.Worker': 'constructor',
      'node:module.syncBuiltinESMExports': 'call',
    }, silentSession),
    example('process-commonjs-state', 'memory', {
      'node:process.mainModule': 'value',
      'node:module.runMain': 'call',
      'node:module.createRequire': 'call',
      'node:module.syncBuiltinESMExports': 'call',
    }, commonJsState, [
      fixture('process-entry.cjs', 'module.exports = { local: require }'),
      fixture('process-observer.cjs', 'module.exports = require.main'),
      fixture('process-failed.cjs', 'throw Error("entry failure")'),
    ]),
    example('process-node-release-metadata', 'node-release-metadata', {
      'node:process.release.lts': 'value',
      'node:process.release.sourceUrl': 'value',
      'node:process.release.headersUrl': 'value',
    }, releaseMetadata),
    example('process-script-no-warnings', 'script-command', {
      'node:process.noProcessWarnings': 'value',
      'node:process.emitWarning': 'event',
    }, command(['--no-warnings', 'process-warnings.cjs'], {
      enabled: true, deleted: true, argument: true, writable: false, code: 'OPTION_PROBE', message: 'observed warning',
    }), [fixture('process-warnings.cjs', warnings)]),
    example('process-commonjs-entry', 'script-command', {
      'node:process.mainModule': 'value',
    }, command(['process-main.cjs'], {
      direct: true, cached: true, filename: true, child: true, id: '.', loading: false, loaded: true,
    }), [
      fixture('process-main.cjs', main),
      fixture('process-child.cjs', 'module.exports = process.mainModule === require.main && module.parent'),
    ]),
    childSpawnCase(),
    promisifiedCommand('exec'),
    promisifiedCommand('execFile'),
    usageCase('cpuUsage'),
    usageCase('threadCpuUsage'),
  ]
}
