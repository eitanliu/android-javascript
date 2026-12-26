import { Readable } from '@jspm/core/nodelibs/stream'
import path from 'path-browserify'
import { inspect } from 'node-inspect-extracted'
import { canonical } from './resolver'
import { operationTarget } from './host-sync'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { canIsolateTests, fileContext, runIsolatedFiles } from './test-isolation'
import { staticImports, testSources } from './test-sources'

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
  if (options.env != null && (typeof options.env !== 'object' || Array.isArray(options.env))) {
    invalidArgumentType('options.env', 'of type object', options.env)
  }
  if (isolation === 'none' && options.env != null) {
    throw Object.assign(new TypeError("The property 'options.env' is not supported with isolation='none'"), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
  if (isolation === 'process' && !canIsolateTests()) unsupported("Process isolation is unavailable. Specify isolation: 'none'.")
  for (const file of files ?? []) {
    if (typeof file !== 'string') invalidArgumentType('path', 'of type string', file)
  }
  if (isolation === 'none' && concurrency != null && concurrency !== false && concurrency !== 1) {
    unsupported('Concurrent test runs are unavailable without isolation')
  }
  const supported = ['files', 'isolation', 'setup', 'cwd', 'concurrency', 'timeout', 'signal',
    'only', 'testNamePatterns', 'testSkipPatterns']
  if (isolation === 'process') {
    supported.push('env', 'argv')
    if (options.argv !== undefined) {
      if (!Array.isArray(options.argv)) invalidArgumentType('options.argv', 'an instance of Array', options.argv)
      for (const [index, value] of options.argv.entries()) {
        if (typeof value !== 'string') invalidArgumentType('options.argv[' + index + ']', 'of type string', value)
      }
    }
  }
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
    this.capture = options[fileContext]?.events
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
    this.capture?.push({ type, data })
    this.stream.emit(type, data)
    this.stream.push({ type, data })
  }

  forward({ type, data }) {
    if (type === 'test:pass' || type === 'test:fail') {
      const counts = this.#counts
      if (data.nesting === 0) data.testNumber = ++counts.topLevel
      if (data.details.type === 'suite') counts.suites++
      else {
        counts.tests++
        if (data.skip !== undefined) counts.skipped++
        else if (data.todo !== undefined) counts.todo++
        else if (type === 'test:pass') counts.passed++
        else if (['testAborted', 'testTimeoutFailure', 'cancelledByParent'].includes(data.details.error?.failureType)) {
          counts.cancelled++
        } else counts.failed++
      }
    }
    this.send(type, data)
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

// Node 24 的默认匹配规则基于相对 cwd 的路径。只按路径片段排除隐藏条目与 node_modules。
function isTestFile(name) {
  const parts = name.split('/')
  if (parts.some(item => item.startsWith('.') || item === 'node_modules')) return false
  const file = parts.pop()
  const ext = path.extname(file)
  if (!['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts'].includes(ext)) return false
  const base = file.slice(0, -ext.length)
  return parts.includes('test') || base === 'test' || base.startsWith('test-') || /[._-]test$/.test(base)
}

let discover
let sources

// 宿主没有同步源码读取入口。只预取 cwd 内已枚举到的相对静态依赖，解析与求值仍交给会话模块加载器。
function collectImports(file, source, candidates, pending) {
  for (const { specifier } of staticImports(file, source)) {
    if (/^\.{1,2}\//.test(specifier)) {
      const base = path.resolve(path.dirname(file), specifier)
      for (const suffix of ['', '.js', '.json', '.cjs', '.mjs', '/index.js', '/index.json']) {
        if (candidates.has(base + suffix)) {
          pending.add(base + suffix)
          break
        }
      }
    }
  }
}

export function installTestDiscovery(files, fs, memory, testFileAccess, preload, lookup) {
  const host = !memory && testFileAccess && files instanceof Map && !files.size
  sources = testSources(files, fs, memory, host, lookup)
  const read = fs.promises.readFile
  const readdir = fs.promises.readdir
  const list = fs.readdirSync
  discover = async (cwd, isolated) => {
    const names = []
    const candidates = new Set()
    if (memory || host) {
      const folders = ['']
      while (folders.length) {
        const dir = folders.pop()
        const folder = path.join(cwd, dir)
        const options = { withFileTypes: true }
        let children
        try {
          children = memory ? list(folder, options) : await readdir(folder, options)
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
          throw error
        }
        for (const child of children) {
          if (child.name.startsWith('.') || child.name === 'node_modules' || child.isSymbolicLink()) continue
          const name = path.join(dir, child.name)
          if (child.isDirectory()) folders.push(name)
          else if (child.isFile()) {
            if (!isolated && host && /\.(?:[cm]?[jt]s|json)$/.test(name)) candidates.add(path.join(cwd, name))
            if (isTestFile(name)) names.push(name)
          }
        }
      }
    } else {
      for (const file of files.keys()) {
        const name = path.relative(cwd, file)
        if (isTestFile(name)) names.push(name)
      }
    }
    const entries = names.sort().map(name => ({ name, file: path.join(cwd, name) }))
    if (!host || isolated) return { entries, load: preload }
    // 仅为本次运行临时提供授权目录内匹配的脚本，不把普通 require 扩展为宿主文件读取。
    const pending = new Set(entries.map(entry => entry.file))
    const added = []
    const release = () => {
      for (const file of added) files.delete(file)
    }
    try {
      for (const file of pending) {
        if (files.has(file)) continue
        const source = (await read(file, 'utf8')).replace(/^\uFEFF/, '')
        files.set(file, source)
        added.push(file)
        if (!file.endsWith('.json')) collectImports(file, source, candidates, pending)
      }
      return { entries, load: preload, release }
    } catch (error) {
      release()
      throw error
    }
  }
}

// 显式文件列表不触发目录扫描。默认按文件新建系统会话，共享模式沿用当前模块缓存。
export function runFiles(options, execute) {
  validate(options)
  const report = new TestReport(options)
  const { files, setup, cwd = process.cwd() } = options
  const isolated = options.isolation !== 'none'
  if (isolated && process.env.NODE_TEST_CONTEXT !== undefined) {
    process.emitWarning('node:test run() is being called recursively within a test file. skipping running files.')
    queueMicrotask(() => report.finish())
    return report.stream
  }
  const root = canonical(cwd.startsWith('/') ? cwd : process.cwd() + '/' + cwd)
  const plan = files == null ? discover(root, isolated) : {
    entries: files.map(name => ({ name, file: path.resolve(root, name) })),
    load: options[fileContext] ? globalThis.require('node:module').runMain : operationTarget(globalThis.require),
  }
  Promise.resolve().then(async () => {
    const { entries, load, release } = files == null ? await plan : plan
    try {
      if (setup) await setup(report.stream)
      if (isolated) await runIsolatedFiles(report, entries, options, sources)
      else await execute(report, entries, load)
      report.finish()
    } finally {
      release?.()
    }
  }).catch(error => report.stream.destroy(error))
  return report.stream
}
