import path from 'path-browserify'
import { sessionBuiltin } from './bindings'

export const fileContext = Symbol('test file context')
let transport

export function canIsolateTests() {
  return !!transport || process.env.NODE_TEST_CONTEXT !== undefined
}

// 子会话只接受自身的一次启动参数，执行入口前撤掉启动函数。没有父会话的宿主函数或系统权限。
export function installTestIsolation(system, request) {
  if (system.testFileIsolation) transport = request
  else if (system.testFileIsolation === false && !system.worker) globalThis.startTestFile = startTestFile
}

function errorFields(error, seen = new Set()) {
  if (error === null || typeof error !== 'object') return typeof error === 'bigint' ? String(error) : error
  if (seen.has(error)) return
  seen.add(error)
  const fields = { __proto__: null }
  for (const key of ['message', 'name', 'stack', 'code', 'failureType', 'exitCode', 'signal', 'actual', 'expected', 'operator']) {
    const value = error[key]
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) fields[key] = value
  }
  if (Object.hasOwn(error, 'cause')) fields.cause = errorFields(error.cause, seen)
  return fields
}

const errorTypes = new Map([Error, RangeError, TypeError, EvalError, SyntaxError, URIError, ReferenceError]
  .map(Type => [Type.name, Type]))

function restoreError(fields) {
  if (fields === null || typeof fields !== 'object') return fields
  const Type = errorTypes.get(fields.name) ?? Error
  const error = new Type(fields.message)
  if (Object.hasOwn(fields, 'cause')) fields.cause = restoreError(fields.cause)
  return Object.assign(error, fields)
}

async function startTestFile(spec) {
  delete globalThis.startTestFile
  const { env, cwd, name, file, worker, options, argv } = spec
  process.env = Object.assign(Object.create(null), env)
  process.chdir(cwd)
  process.argv = [process.execPath, file, ...argv]
  const events = []
  for (const stream of ['stdout', 'stderr']) {
    process[stream]._write = (bytes, encoding, done) => {
      events.push({ type: 'test:' + stream, data: { file: name, message: bytes.toString() } })
      done()
    }
  }
  const context = { worker, events }
  const results = sessionBuiltin('node:test').run({
    ...options, [fileContext]: context, files: [file], isolation: 'none',
  })
  // 文件事件由报告器在发出时捕获，避免 stdout 和测试通知在异步迭代时交换顺序。
  for await (const item of results) {
    const details = item.data.details
    if (details?.error) details.error = errorFields(details.error)
  }
  const published = context.standalone
    ? events.filter(item => item.type === 'test:stdout' || item.type === 'test:stderr')
    : events
  return { events: published, code: context.failed ? 1 : process.exitCode ?? 0 }
}

function argumentsFor(options, report, entry, worker) {
  const env = Object.create(null)
  env.NODE_TEST_CONTEXT = 'child-v8'
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined) env[key] = String(value)
  }
  env.NODE_TEST_WORKER_ID = worker
  return {
    name: entry.name, file: entry.file, argv: options.argv ?? [], env, worker,
    cwd: path.resolve(process.cwd(), options.cwd ?? '.'),
    options: {
      only: options.only, timeout: options.timeout,
      testNamePatterns: report.include?.map(String),
      testSkipPatterns: report.exclude?.map(String),
    },
  }
}

async function runFile(sources, spec, signal) {
  let task
  const stopped = Promise.withResolvers()
  function cancel() {
    task?.cancel()
    const reason = signal.reason
    const error = reason && typeof reason === 'object' && Object.isExtensible(reason)
      ? reason : new Error('The test was aborted', { cause: reason })
    error.failureType = 'testAborted'
    stopped.resolve({ cancelled: error })
  }
  async function execute() {
    const files = await sources(spec.file, spec.cwd, signal)
    if (signal?.aborted) return stopped.promise
    const input = JSON.stringify(JSON.stringify(spec))
    task = transport('testFile', [files, 'return globalThis.startTestFile(JSON.parse(' + input + '))'])
    const result = await task.promise
    return result.value === undefined ? result : JSON.parse(result.value)
  }
  if (!signal) return execute()
  if (signal.aborted) {
    cancel()
    return stopped.promise
  }
  // 预取源码期间也可以中止，不等待主机读完文件，更不能在中止后再启动子会话。
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([execute(), stopped.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function fileFailure(result, failedTests) {
  const { code, signal, cancelled } = result
  if (cancelled) return cancelled
  if (!code && !signal && !failedTests) return
  return Object.assign(new Error('test failed'), {
    code: 'ERR_TEST_FAILURE', failureType: failedTests ? 'subtestsFailed' : 'testCodeFailure',
    cause: 'test failed', stack: undefined, exitCode: signal ? null : code || 1, signal: signal ?? null,
  })
}

const executionEvents = new Set(['test:enqueue', 'test:dequeue', 'test:complete', 'test:log'])

function fileResult(report, entry, result) {
  const { info } = entry
  const events = result.events ?? []
  const summary = events.find(item => item.type === 'test:summary')?.data
  const hasTests = summary?.counts.topLevel > 0
  const error = fileFailure(result, hasTests && !summary.success)
  const details = { type: 'test', duration_ms: performance.now() - entry.start }
  if (error) details.error = error
  const ordered = []
  for (const { type, data } of events) {
    if (type === 'test:plan' && data.nesting === 0 && hasTests) continue
    if (type === 'test:diagnostic' && data.file === undefined) continue
    data.entryFile = info.file
    if (type === 'test:summary') data.file = entry.file
    if (type === 'test:plan' && !data.nesting) Object.assign(data, { file: entry.file, line: 1, column: 1 })
    if (data.details?.error) data.details.error = restoreError(data.details.error)
    if (executionEvents.has(type)) report.send(type, data)
    else ordered.push({ type, data })
  }
  if (!hasTests || (error && error.failureType !== 'subtestsFailed')) {
    entry.outcome = { type: error ? 'test:fail' : 'test:pass', data: { ...info, details } }
  }
  entry.complete = { ...info, testNumber: info.testId, details: { ...details, passed: !error } }
  entry.ordered = ordered
}

// 每个文件占用一个独立系统会话。执行事件跟随任务完成顺序，结果和输出按文件顺序交付。
export async function runIsolatedFiles(report, entries, options, sources) {
  const { concurrency, signal } = options
  const limit = typeof concurrency === 'number' ? concurrency : concurrency === false ? 1
    : concurrency ? Infinity : Math.max(1, sessionBuiltin('node:os').availableParallelism() - 1)
  const pending = new Set()
  let queued = 0
  let next = 0
  function flush() {
    while (entries[next]?.ordered) {
      const entry = entries[next++]
      for (const item of entry.ordered) report.forward(item)
      entry.ordered = undefined
      if (entry.complete) report.send('test:complete', entry.complete)
      // 普通文件先完成执行，再按报告顺序发出本文件的 start 与 pass/fail。
      if (entry.outcome) {
        report.send('test:start', entry.info)
        report.forward(entry.outcome)
      }
    }
  }
  async function launch(entry, worker) {
    const { info } = entry
    entry.start = performance.now()
    report.send('test:dequeue', { ...info, type: 'test' })
    const spec = argumentsFor(options, report, entry, String(worker))
    let result
    try {
      result = await runFile(sources, spec, signal)
    } catch (error) {
      result = { code: 1, events: [{ type: 'test:stderr', data: { file: entry.name, message: String(error) + '\n' } }] }
    }
    fileResult(report, entry, result)
    if (entries[next] !== entry) {
      report.send('test:complete', entry.complete)
      entry.complete = undefined
    }
    flush()
    if (queued < entries.length) await launch(entries[queued++], worker)
  }
  for (const [index, entry] of entries.entries()) {
    entry.info = {
      name: entry.name, nesting: 0, testId: index + 1, parentId: 0, tags: [],
      file: path.resolve(process.cwd(), entry.name), line: 1, column: 1,
    }
    report.send('test:enqueue', { ...entry.info, type: 'test' })
    if (index < limit) pending.add(launch(entries[queued++], index + 1))
  }
  await Promise.all(pending)
}
