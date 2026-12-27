import { assert } from './assertions'
import { operationTarget } from './host-sync'
import { invalidArgumentType } from './platform-operations'
import { constructorNames, lazy } from './properties'
import { ResourceReference } from './resources'
import { mockAssertions, MockTracker } from './test-mock'
import { runFiles } from './test-run'
import { fileContext } from './test-isolation'
import { finishSnapshots, snapshot, snapshotAssertions } from './test-snapshot'
import { selectOnly, testTags } from './test-context'

// 每个 isolate 拥有独立的测试注册表。默认隔离的文件在各自的会话中注册。
const custom = new Map()
const assertions = [
  'deepEqual', 'deepStrictEqual', 'doesNotMatch', 'doesNotReject', 'doesNotThrow', 'equal', 'fail', 'ifError',
  'match', 'notDeepEqual', 'notDeepStrictEqual', 'notEqual', 'notStrictEqual', 'partialDeepStrictEqual',
  'rejects', 'strictEqual', 'throws', ...Object.keys(mockAssertions),
]
const hookNames = ['before', 'after', 'beforeEach', 'afterEach']
let active
let building
let running
let header = false
let finish
const root = createScope(null, '', {}, undefined, false)
root.context = { name: '<root>', fullName: '<root>', signal: root.controller.signal }

function createScope(parent, name, options, fn, suite) {
  const group = {
    parent, name, options, fn, suite, report: parent?.report,
    fullName: parent?.fullName ? parent.fullName + ' > ' + name : name,
    depth: parent ? parent.depth + 1 : -1,
    controller: new AbortController(), children: [], count: 0, checks: 0,
    tail: Promise.resolve(), passed: false, error: null, failedChildren: 0,
  }
  for (const hook of hookNames) group[hook] = []
  return group
}

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

function validate(options) {
  if (options.timeout !== undefined) {
    if (typeof options.timeout !== 'number') invalidArgumentType('options.timeout', 'of type number', options.timeout)
    if (!(options.timeout >= 0 && options.timeout <= 2147483647)) {
      throw Object.assign(new RangeError('Invalid options.timeout'), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  if (options.signal != null && typeof options.signal.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', options.signal)
  }
}

function write(depth, line) {
  process.stdout.write('    '.repeat(depth) + line.replace(/[\r\n]/g, ' ') + '\n')
}

function registerHook(group, name, fn, options = {}) {
  if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function', fn)
  validate(options)
  group[name].push({ fn, options })
}

function diagnostic(group, message) {
  if (group.report) group.messages.push(String(message))
  else write(group.depth + 1, '# ' + message)
}

function log(group, message, data) {
  if (group.report) group.report.send('test:log', { ...group.info, message, data })
  else diagnostic(group, data === undefined ? message : message + ' ' + data)
}

// 两种上下文各有独立原型，方法从调用时的接收者取所属测试，断言表只在同一实例内复用。
class SuiteContext {
  #suite
  constructor(suite) {
    this.#suite = suite
  }
  get signal() { return this.#suite.signal }
  get name() { return this.#suite.name }
  get filePath() { return this.#suite.entryFile }
  get fullName() { return this.#suite.fullName }
  get passed() { return this.#suite.passed }
  get attempt() { return this.#suite.attempt ?? 0 }
  diagnostic(message) {
    diagnostic(this.#suite, message)
  }
  log(message, data) {
    log(this.#suite, message, data)
  }
}

class TestContext {
  #test
  #assertions
  constructor(test) {
    this.#test = test
  }
  get signal() { return this.#test.signal }
  get name() { return this.#test.name }
  get filePath() { return this.#test.entryFile }
  get fullName() { return this.#test.fullName }
  get error() { return this.#test.error }
  get passed() { return this.#test.passed }
  get attempt() { return this.#test.attempt ?? 0 }
  get tags() { return this.#test.tags }
  get workerId() { return Number(process.env.NODE_TEST_WORKER_ID) || undefined }
  diagnostic(message) {
    diagnostic(this.#test, message)
  }
  log(message, data) {
    log(this.#test, message, data)
  }
  plan(count) {
    if (this.#test.plan !== undefined) throw failure('ERR_TEST_FAILURE', 'cannot set plan more than once')
    if (typeof count !== 'number') invalidArgumentType('count', 'of type number', count)
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) {
      throw Object.assign(new RangeError('Invalid plan'), { code: 'ERR_OUT_OF_RANGE' })
    }
    this.#test.plan = count
  }
  get assert() {
    return this.#assertions ??= contextAssertions(this.#test, this)
  }
  get mock() {
    return this.#test.mock ??= new MockTracker()
  }
  runOnly(value) { this.#test.runOnlySubtests = !!value }
  skip(reason) { this.#test.options.skip = reason || true }
  todo(reason) { this.#test.options.todo = reason || true }
  test(name, options, fn) {
    if (this.#test.plan !== undefined) this.#test.checks++
    return register(this.#test, false, undefined, name, options, fn)
  }
  before(fn, options) { registerHook(this.#test, 'before', fn, options) }
  after(fn, options) { registerHook(this.#test, 'after', fn, options) }
  beforeEach(fn, options) { registerHook(this.#test, 'beforeEach', fn, options) }
  afterEach(fn, options) { registerHook(this.#test, 'afterEach', fn, options) }

  // waitFor 可独立提取。超时与单次异步调用并行，即使条件一直未决也能按期拒绝。
  waitFor(condition, options = {}) {
    if (typeof condition !== 'function') invalidArgumentType('condition', 'of type function', condition)
    if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
    const { interval = 50, timeout = 1000 } = options
    for (const [key, value] of Object.entries({ interval, timeout })) {
      if (typeof value !== 'number') invalidArgumentType('options.' + key, 'of type number', value)
      if (!(value >= 0 && value <= 2147483647)) {
        throw Object.assign(new RangeError('The value of "options.' + key +
          '" is out of range. It must be >= 0 && <= 2147483647. Received ' + value), { code: 'ERR_OUT_OF_RANGE' })
      }
    }
    const result = Promise.withResolvers()
    let pending
    let reason
    let completed = false
    const deadline = setTimeout(() => {
      completed = true
      clearTimeout(pending)
      result.reject(new Error('waitFor() timed out', reason))
    }, timeout)
    async function poll() {
      try {
        const value = await operationTarget.awaited(condition)()
        clearTimeout(deadline)
        result.resolve(value)
      } catch (cause) {
        reason = { cause }
        if (!completed) pending = setTimeout(poll, interval)
      }
    }
    poll()
    return result.promise
  }
}

constructorNames({ SuiteContext, TestContext })

function createContext(group) {
  group.signal = group.controller.signal
  group.entryFile = group.parent?.file ?? group.parent?.context?.filePath ?? process.argv[1]
  return group.suite ? new SuiteContext(group) : new TestContext(group)
}

// 在上下文首次读取 assert 时绑定当前断言。后续重新注册只影响尚未取过断言表的上下文。
function contextAssertions(group, context) {
  const methods = Object.create(null)
  // 断言表只在首次访问时绑定当时的计划。t.test() 则按每次创建子测试时的计划计数。
  const planned = group.plan !== undefined
  for (const name of [...assertions, ...Object.keys(snapshotAssertions), ...custom.keys(), 'ok']) {
    const registered = custom.get(name)
    const fn = registered ?? snapshotAssertions[name] ?? mockAssertions[name] ?? assert[name]
    methods[name] = (...args) => {
      if (planned) group.checks++
      const result = Reflect.apply(fn, context, args)
      // 内存卷同步比对；授权目录的回包必须在测试结算前检查，即使调用者未显式等待。
      if (!registered && Object.hasOwn(snapshotAssertions, name) && result instanceof Promise) {
        group.pendingSnapshots ??= []
        group.pendingSnapshots.push(result.catch(error => { group.snapshotError ??= error }))
      }
      return result
    }
  }
  return methods
}

function call(fn, context) {
  const task = operationTarget.awaited(fn)
  if (fn.length < 2) return Reflect.apply(task, context, [context])
  return new Promise((resolve, reject) => {
    // 同步 done 不能抢先结算。先检查同一次调用是否重复完成、抛错或同时返回 Promise。
    let completed = false
    const done = error => {
      if (completed) {
        reject(failure('ERR_TEST_FAILURE', 'Callback called multiple times'))
        return
      }
      completed = true
      queueMicrotask(() => error ? reject(error) : resolve())
    }
    const result = Reflect.apply(task, context, [context, done])
    if (result?.then) {
      Promise.resolve(result).catch(reject)
      reject(failure('ERR_TEST_FAILURE', 'A callback test must not also return a Promise'))
    }
  })
}

async function limited(run, options, controller) {
  const { timeout, signal } = options
  if (timeout == null && !signal) return run()
  const stop = Promise.withResolvers()
  function abort(error) {
    controller.abort(error)
    stop.reject(error)
  }
  const cancel = () => abort(signal.reason ?? failure('ABORT_ERR', 'The operation was aborted'))
  let timer
  if (signal?.aborted) cancel()
  else signal?.addEventListener('abort', cancel, { once: true })
  if (timeout != null) timer = setTimeout(() => abort(failure('ERR_TEST_FAILURE', 'Test exceeded ' + timeout + 'ms')), timeout)
  try {
    return await Promise.race([stop.promise, Promise.resolve().then(() => {
      if (!signal?.aborted) return run()
    })])
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

async function hooks(entries, group) {
  for (const { fn, options } of entries) {
    await limited(() => call(fn, group.context), options, group.controller)
  }
}

function executeBefore(group) {
  return group.started ??= hooks(group.before, group)
}

async function execute(group) {
  const { parent, options, depth } = group
  // 进入测试后调用 t.skip() 只改变报告结果，不能跳过已经开始的测试所需的清理钩子。
  const skippedAtStart = !!options.skip
  if (!group.report && !selectOnly(group)) return
  const previous = active
  active = group
  const parents = []
  for (let p = parent; p; p = p.parent) parents.push(p)
  if (group.report) {
    if (parent.suite) group.report.enqueue(group)
    group.report.dequeue(group)
    group.startedAt = performance.now()
  } else if (!header) {
    header = true
    write(0, 'TAP version 13')
  }
  if (!group.report) write(depth, '# Subtest: ' + group.name)
  try {
    if (!skippedAtStart) {
      await limited(async () => {
        await executeBefore(parent)
        if (group.suite) {
          await group.registration
          await executeBefore(group)
          for (const child of group.children) await execute(child)
        } else {
          for (const p of [...parents].reverse()) await hooks(p.beforeEach, group)
          if (group.fn) await call(group.fn, group.context)
        }
        if (group.pendingSnapshots) await Promise.all(group.pendingSnapshots)
        if (group.snapshotError) throw group.snapshotError
        await group.tail
        if (group.failedChildren) throw failure('ERR_TEST_FAILURE', group.failedChildren + ' subtests failed')
        if (group.plan !== undefined && group.plan !== group.checks) {
          throw failure('ERR_TEST_FAILURE', 'plan expected ' + group.plan + ' assertions but received ' + group.checks)
        }
      }, options, group.controller)
    }
    group.passed = true
  } catch (error) {
    group.error = error ?? failure('ERR_TEST_FAILURE', 'Test failed')
  } finally {
    if (!skippedAtStart) {
      try {
        if (!group.suite) for (const p of parents) await hooks(p.afterEach, group)
        await hooks(group.after, group)
      } catch (error) {
        group.error = error
        group.passed = false
      }
    }
    if (group.pendingSnapshots && !group.controller.signal.aborted) {
      await Promise.all(group.pendingSnapshots)
      if (group.snapshotError) {
        group.error ??= group.snapshotError
        group.passed = false
      }
    }
    group.controller.abort()
    // afterEach 和 after 仍可检查替身，父测试继续执行前才恢复本层的对象。
    try {
      group.mock?.reset()
    } catch (error) {
      group.error = error
      group.passed = false
    }
    active = previous
  }
  if (options.expectFailure && !options.skip) {
    group.passed = !group.passed
    if (!group.passed) group.error = failure('ERR_TEST_FAILURE', 'Expected test to fail')
  }
  if (!group.passed && !options.todo && !options.skip) {
    parent.failedChildren++
    if (parent === root) process.exitCode = 1
  }
  if (group.report) return group.report.complete(group)
  if (group.count) write(depth + 1, '1..' + group.count)
  const label = options.skip ? 'SKIP' : options.todo ? 'TODO' : ''
  const reason = options.skip || options.todo
  const suffix = label ? ' # ' + label + (typeof reason === 'string' ? ' ' + reason : '') : ''
  write(depth, (group.passed ? 'ok ' : 'not ok ') + (++parent.count) + ' - ' + group.name + suffix)
  if (!group.passed) write(depth + 1, '# ' + String(group.error))
}

function endBatch() {
  if (finish) clearImmediate(finish)
  finish = setImmediate(async () => {
    const tail = root.tail
    await tail
    if (tail !== root.tail) return
    try {
      await hooks(root.after.splice(0), root)
      await finishSnapshots()
    } catch (error) {
      process.exitCode = 1
      write(0, '# ' + String(error))
    }
    write(0, '1..' + root.count)
    finish = undefined
    header = false
    root.count = 0
    root.runOnlySubtests = false
    root.hasOnlyTests = false
  })
}

function register(parent, suite, mode, name, options, fn) {
  if (typeof name !== 'string') {
    fn = options
    options = name
    name = undefined
  }
  if (typeof options === 'function') {
    fn = options
    options = undefined
  }
  if (typeof fn !== 'function') fn = undefined
  options = { ...options }
  if (parent.report) {
    options.timeout ??= parent.options.timeout
    options.signal ??= parent.options.signal
  }
  if (mode) options[mode] = true
  // 父套件的待办状态会传递给子项，说明文字只属于声明它的那一项。
  if (parent.options.todo && !options.todo) options.todo = true
  validate(options)
  const group = createScope(parent, name || fn?.name || '<anonymous>', options, fn, suite)
  group.tags = testTags(parent.tags, options.tags)
  if (options.only && group.report?.filterOnly !== false) {
    parent.runOnlySubtests = true
    // 声明套件时保留命中子项的祖先。运行中的 t.test() 只影响所属测试的后续同级子项。
    if (!parent.parent || parent.suite) {
      for (let owner = parent; owner && !owner.hasOnlyTests; owner = owner.parent) owner.hasOnlyTests = true
    }
  }
  group.context = createContext(group)
  if (group.report && !group.report.register(group)) return Promise.resolve()
  if (!suite && options.plan !== undefined) group.context.plan(options.plan)
  if (suite && fn && !options.skip) {
    const previous = building
    building = group
    try {
      group.registration = Promise.resolve(call(fn, group.context))
    } catch (error) {
      group.registration = Promise.reject(error)
    } finally {
      building = previous
    }
    group.registration.catch(() => {})
  }
  if (parent === running || (parent.suite && building === parent)) {
    parent.children.push(group)
    return Promise.resolve()
  }
  const reference = new ResourceReference('Test')
  reference.start()
  parent.tail = parent.tail.then(() => execute(group)).finally(() => reference.stop())
  if (parent === root) endBatch()
  return parent.tail
}

function entry(suite) {
  const create = mode => function (name, options, fn) {
    return register(building ?? active ?? running ?? root, suite, mode, name, options, fn)
  }
  const result = create()
  for (const mode of ['expectFailure', 'skip', 'todo', 'only']) result[mode] = create(mode)
  return result
}

function run(options = {}) {
  if (options?.timeout != null) validate(options)
  return runFiles(options, async (report, entries, load) => {
    if (active || building || running) throw failure('ERR_INVALID_STATE', 'A test run is already active')
    const scope = createScope(null, '', options, undefined, false)
    scope.runOnlySubtests = !!options.only
    scope.context = { name: '<root>', fullName: '<root>', signal: scope.controller.signal }
    scope.report = report
    const worker = process.env.NODE_TEST_WORKER_ID
    process.env.NODE_TEST_WORKER_ID = options[fileContext]?.worker ?? '1'
    running = scope
    try {
      for (const { name, file } of entries) {
        scope.file = file
        const before = scope.children.length
        let importError
        try {
          await load(file)
        } catch (error) {
          importError = error || failure('ERR_TEST_FAILURE', 'Test file failed to load')
          if (error?.code === 'MODULE_NOT_FOUND') {
            importError = Object.assign(new Error(error.message), { code: 'ERR_MODULE_NOT_FOUND' })
          }
        }
        if (options[fileContext] && (importError || before === scope.children.length)) {
          const target = options[fileContext]
          target.standalone = true
          if (importError) {
            target.failed = true
            process.stderr.write((importError.stack ?? String(importError)) + '\n')
          }
          continue
        }
        if (importError || before === scope.children.length) {
          register(scope, false, undefined, name, {}, () => {
            if (importError) throw importError
          })
          scope.children.at(-1).importError = importError
        }
      }
      report.select(scope)
      for (const child of scope.children) await execute(child)
      await hooks(scope.after, scope)
      await finishSnapshots()
    } finally {
      running = undefined
      if (worker === undefined) delete process.env.NODE_TEST_WORKER_ID
      else process.env.NODE_TEST_WORKER_ID = worker
    }
  })
}

export const nodeTest = entry(false)
const describe = entry(true)
for (const name of hookNames) {
  nodeTest[name] = (fn, options) => registerHook(building ?? active ?? running ?? root, name, fn, options)
}
Object.assign(nodeTest, {
  test: nodeTest,
  it: nodeTest,
  describe,
  suite: describe,
  run,
  getTestContext: () => (building ?? active)?.context,
})
lazy(nodeTest, 'mock', () => new MockTracker())
lazy(nodeTest, 'snapshot', () => snapshot)
lazy(nodeTest, 'assert', () => ({
  __proto__: null,
  register(name, fn) {
    if (typeof name !== 'string') invalidArgumentType('name', 'of type string', name)
    if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function', fn)
    custom.set(name, fn)
  },
}))
