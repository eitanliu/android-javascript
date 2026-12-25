import { Readable } from '@jspm/core/nodelibs/stream'
import path from 'path-browserify'
import { inspect } from 'node-inspect-extracted'
import { operationTarget } from './host-sync'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'ERR_NOT_SUPPORTED' })
}

function patterns(value, key) {
  if (value == null) return
  return (Array.isArray(value) ? value : [value]).map((item, index) => {
    const name = 'options.' + key + '[' + index + ']'
    if (item instanceof RegExp) return new RegExp(item)
    if (typeof item !== 'string') invalidArgumentType(name, 'of type string or an instance of RegExp', item)
    const literal = /^\/(.*)\/([a-z]*)$/.exec(item)
    try {
      return literal ? new RegExp(literal[1], literal[2]) : new RegExp(item)
    } catch (error) {
      const message = "The property '" + name + "' is an invalid regular expression. " + error.message + '. Received ' + inspect(item)
      throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  })
}

function matches(list, group) {
  return list?.some(pattern => {
    pattern.lastIndex = 0
    if (pattern.test(group.name)) return true
    pattern.lastIndex = 0
    return pattern.test(group.patternName)
  })
}

function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    invalidArgumentType('options', 'of type object', options)
  }
  const { files, isolation = 'process', setup, cwd, concurrency, signal } = options
  if (files != null && !Array.isArray(files)) invalidArgumentType('options.files', 'an instance of Array', files)
  for (const key of ['watch', 'forceExit', 'only', 'randomize', 'coverage']) {
    if (options[key] != null && typeof options[key] !== 'boolean') {
      invalidArgumentType('options.' + key, 'of type boolean', options[key])
    }
  }
  if (concurrency != null && typeof concurrency !== 'boolean') {
    if (typeof concurrency !== 'number') invalidArgumentType('options.concurrency', 'one of type boolean or number', concurrency)
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 0xffffffff) {
      const range = Number.isInteger(concurrency) ? '>= 1 && <= 4294967295' : 'an integer'
      const message = 'The value of "options.concurrency" is out of range. It must be ' + range + '. Received ' + concurrency
      throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  if (setup != null && typeof setup !== 'function') invalidArgumentType('options.setup', 'of type function', setup)
  if (cwd !== undefined && typeof cwd !== 'string') invalidArgumentType('options.cwd', 'of type string', cwd)
  if (signal != null && typeof signal.aborted !== 'boolean') {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
  if (isolation !== 'none' && isolation !== 'process') {
    throw Object.assign(new TypeError("The property 'options.isolation' must be one of: 'process', 'none'."), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
  if (isolation === 'none' && options.env != null) {
    throw Object.assign(new TypeError("The property 'options.env' is not supported with isolation='none'"), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
  if (isolation !== 'none') unsupported("Process isolation is unavailable. Specify isolation: 'none'.")
  if (!files) unsupported('Test discovery is unavailable. Specify options.files.')
  for (const file of files) {
    if (typeof file !== 'string') invalidArgumentType('path', 'of type string', file)
  }
  if (concurrency != null && concurrency !== false && concurrency !== 1) unsupported('Concurrent test runs are unavailable')
  const supported = ['files', 'isolation', 'setup', 'cwd', 'concurrency', 'timeout', 'signal',
    'only', 'testNamePatterns', 'testSkipPatterns']
  for (const key of Object.keys(options)) {
    if (!supported.includes(key) && options[key] != null && options[key] !== false) unsupported('Unsupported option: ' + key)
  }
}

class TestsStream extends Readable {
  constructor() {
    super({ objectMode: true, highWaterMark: Number.MAX_SAFE_INTEGER })
  }

  _read() {}
}
constructorNames({ TestsStream })

function location(file) {
  const stack = new Error().stack?.split('\n') ?? []
  for (const frame of stack) {
    const index = frame.lastIndexOf(file + ':')
    if (index < 0) continue
    const match = /^(\d+):(\d+)/.exec(frame.slice(index + file.length + 1))
    // CommonJS 由 Function 构造，运行时会在函数体之前插入两行。
    if (match) return { file, line: Math.max(1, Number(match[1]) - 2), column: Number(match[2]) }
  }
  return { file }
}

class TestReport {
  constructor(options) {
    this.include = patterns(options.testNamePatterns, 'testNamePatterns')
    this.exclude = patterns(options.testSkipPatterns, 'testSkipPatterns')
    this.only = options.only === true
  }

  // 套件本身、其后代都可能命中。先完成发现，再发出可见用例的排队事件，保留原始 testId。
  select(scope) {
    const discover = group => {
      group.included = !this.include || group.parent.included || matches(this.include, group)
      group.excluded = group.parent.excluded || matches(this.exclude, group)
      group.focused = group.options.only ?? group.parent.focused
      if (group.options.only) this.only = true
      for (const child of group.children) discover(child)
      group.hasMatch = group.included || group.children.some(child => child.hasMatch)
      group.hasFocus = group.focused || group.children.some(child => child.hasFocus)
    }
    for (const group of scope.children) discover(group)
    const prune = parent => {
      parent.children = parent.children.filter(group => {
        if (group.excluded || !group.hasMatch || group.options.only === false || (this.only && !group.hasFocus)) return false
        prune(group)
        return true
      })
    }
    prune(scope)
    for (const group of scope.children) this.enqueue(group)
  }

  stream = new TestsStream()
  #id = 0
  #start = performance.now()
  #counts = { __proto__: null, tests: 0, failed: 0, passed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0, suites: 0 }

  send(type, fields) {
    const data = { __proto__: null, ...fields }
    this.stream.emit(type, data)
    this.stream.push({ type, data })
  }

  register(group) {
    const { parent, name, depth: nesting, options } = group
    group.patternName = parent.patternName ? parent.patternName + ' ' + name : name
    const tags = Array.isArray(options.tags) ? options.tags.slice() : []
    group.location = location(group.context.filePath)
    group.info = { nesting, name, testId: ++this.#id, parentId: parent.info?.testId ?? 0, tags, ...group.location }
    group.messages = []
    if (parent.parent && !parent.suite) {
      if (matches(this.exclude, group) || options.only === false ||
          (this.only && !parent.focused && !options.only)) return false
      this.enqueue(group)
    }
    return true
  }

  enqueue(group) {
    this.send('test:enqueue', { ...group.info, type: group.suite ? 'suite' : 'test' })
    if (!group.parent.count && (!group.parent.children.length || group.parent.children[0] === group)) this.dequeue(group)
  }

  dequeue(group) {
    if (group.dequeued) return
    group.dequeued = true
    this.send('test:dequeue', { ...group.info, type: 'test' })
  }

  #announce(group) {
    if (!group.info || group.announced) return
    this.#announce(group.parent)
    group.announced = true
    this.send('test:start', group.info)
  }

  complete(group) {
    const { depth, options, passed, parent, info, error } = group
    const counts = this.#counts
    const cancelled = !passed && group.controller.signal.reason === error
    if (!depth) counts.topLevel++
    if (group.suite) counts.suites++
    else {
      counts.tests++
      if (options.skip) counts.skipped++
      else if (options.todo) counts.todo++
      else if (passed) counts.passed++
      else if (cancelled) counts.cancelled++
      else counts.failed++
    }
    const details = { duration_ms: performance.now() - group.startedAt, type: group.suite ? 'suite' : 'test' }
    if (parent.suite) details.classname = parent.fullName
    if (!passed) {
      if (group.importError) details.error = group.importError
      else if (cancelled && options.signal?.reason !== error) {
        details.error = Object.assign(new Error('test timed out after ' + options.timeout + 'ms'), {
          code: 'ERR_TEST_FAILURE', failureType: 'testTimeoutFailure',
        })
      } else {
        details.error = Object.assign(new Error(error?.message ?? String(error)), {
          code: 'ERR_TEST_FAILURE', cause: error,
          failureType: cancelled ? 'testAborted' : group.failedChildren ? 'subtestsFailed' : 'testCodeFailure',
        })
      }
    }
    const item = { ...info, testNumber: ++parent.count, details }
    for (const key of ['skip', 'todo', 'expectFailure']) if (options[key]) item[key] = options[key]
    this.send('test:complete', { ...item, details: { ...details, passed } })
    this.#announce(group)
    if (group.count) this.send('test:plan', { nesting: depth + 1, count: group.count, ...group.location })
    if (details.classname) item.classname = details.classname
    this.send(passed ? 'test:pass' : 'test:fail', item)
    for (const message of group.messages) {
      this.send('test:diagnostic', { nesting: depth, message, level: 'info', ...group.location })
    }
  }

  finish() {
    const counts = this.#counts
    const duration_ms = performance.now() - this.#start
    this.send('test:plan', { nesting: 0, count: counts.topLevel })
    const { tests, suites, passed: pass, failed: fail, cancelled, skipped, todo } = counts
    for (const [label, value] of Object.entries({ tests, suites, pass, fail, cancelled, skipped, todo, duration_ms })) {
      this.send('test:diagnostic', { nesting: 0, message: label + ' ' + value, level: 'info' })
    }
    this.send('test:summary', { success: !fail && !cancelled, counts, duration_ms, file: undefined })
    this.stream.push(null)
  }
}

// 仅使用当前会话的模块加载器。显式文件列表不会触发目录扫描，也不会创建额外进程。
export function runFiles(options, execute) {
  validate(options)
  const report = new TestReport(options)
  const { files, setup, cwd = process.cwd() } = options
  const entries = files.map(name => ({ name, file: path.resolve(cwd, name) }))
  const load = operationTarget(globalThis.require)
  Promise.resolve().then(async () => {
    if (setup) await setup(report.stream)
    await execute(report, entries, load)
    report.finish()
  }).catch(error => report.stream.destroy(error))
  return report.stream
}
