import path from 'path-browserify'
import { installSourceMaps } from './source-maps'
import { alternateCall } from './host-sync'
import { installSignals } from './signals'
import { milestone } from './diagnostics'
import { constructorNames, lazy } from './properties'
import { failure, invalidArgumentType } from './platform-operations'
import { allowedEnvironmentFlags } from './startup-options'

function finalizers(process) {
  const subscriptions = new Map()
  const registry = new FinalizationRegistry(remove)
  function remove(item) {
    const group = subscriptions.get(item.event)
    if (!group?.items.delete(item)) return
    registry.unregister(item)
    if (group.items.size === 0) {
      process.off(item.event, group.run)
      subscriptions.delete(item.event)
    }
  }
  function subscribe(event, value, callback) {
    if (!value || !['function', 'object'].includes(typeof value) || Array.isArray(value)) {
      invalidArgumentType('obj', 'of type object', value)
    }
    let group = subscriptions.get(event)
    if (!group) {
      const items = new Set()
      const run = () => {
        for (const item of [...items]) {
          const object = item.ref.deref()
          remove(item)
          if (object) item.callback(object, event)
        }
      }
      group = { items, run }
      process.on(event, run)
      subscriptions.set(event, group)
    }
    const item = { event, ref: new WeakRef(value), callback }
    group.items.add(item)
    registry.register(value, item, item)
    return cancellation(item)
  }
  // 不捕获 register 的 value 参数。同一对象的其他注册仍然有效。
  function cancellation(item) {
    function unregister() {
      remove(item)
    }
    return Object.defineProperty(unregister, 'name', { value: 'unregister' })
  }
  function register(value, fn) {
    return subscribe('exit', value, fn)
  }
  function registerBeforeExit(value, fn) {
    return subscribe('beforeExit', value, fn)
  }
  function unregister(value) {
    for (const { items } of subscriptions.values()) {
      for (const item of items) if (item.ref.deref() === value) remove(item)
    }
  }
  const api = { register, registerBeforeExit, unregister }
  constructorNames(api)
  return api
}

function diagnostics(process, os, fs, request, resources) {
  let number = 0
  async function counters() {
    if (!resources) return
    const read = name => request('usage', [name]).promise
    const [app, thread, available, rss] = await Promise.all([
      read('resourceUsage'), read('threadCpuUsage'), read('availableMemory'), read('rss'),
    ])
    return {
      resourceUsage: {
        userCpuSeconds: app.userCPUTime / 1e6,
        kernelCpuSeconds: app.systemCPUTime / 1e6,
        available_memory: available,
        rss,
        maxRss: app.maxRSS * 1024,
        pageFaults: { IORequired: app.majorPageFault, IONotRequired: app.minorPageFault },
        fsActivity: { reads: app.fsRead, writes: app.fsWrite },
      },
      uvthreadResourceUsage: {
        userCpuSeconds: thread.user / 1e6,
        kernelCpuSeconds: thread.system / 1e6,
      },
    }
  }
  function report(error, filename = null, usage) {
    if (error === undefined) {
      error = Object.assign(new Error('JavaScript Callstack'), { code: 'ERR_SYNTHETIC' })
      error.name = 'Error [ERR_SYNTHETIC]'
    } else if (!error || typeof error !== 'object' || Array.isArray(error)) invalidArgumentType('err', 'of type object', error)
    const time = new Date()
    const [message, ...stack] = String(error.stack ?? 'No stack.').split('\n')
    const header = {
      reportVersion: 5, event: 'JavaScript API', trigger: filename ? 'API' : 'GetReport', filename,
      dumpEventTime: time.toISOString(), dumpEventTimeStamp: String(time.getTime()),
      processId: process.pid, cwd: process.cwd(), commandLine: process.argv.slice(),
      ...(process.version ? { nodejsVersion: process.version } : {}),
      arch: process.arch, platform: process.platform, componentVersions: { ...process.versions },
      release: { ...process.release }, osName: os.type(), osRelease: os.release(),
      osVersion: os.version(), osMachine: os.machine(), cpus: os.cpus(), host: os.hostname(),
    }
    if (!api.excludeNetwork) header.networkInterfaces = Object.values(os.networkInterfaces()).flat()
    const errorProperties = Object.fromEntries(Object.entries(error).filter(([key]) =>
      !['name', 'message', 'stack'].includes(key)).map(([key, value]) => [key, String(value)]))
    const result = {
      header,
      javascriptStack: { message, stack: stack.map(line => line.trim()), errorProperties },
      javascriptHeap: { memoryLimit: process.constrainedMemory() },
      nativeStack: [], resourceUsage: usage?.resourceUsage ?? {}, uvthreadResourceUsage: usage?.uvthreadResourceUsage ?? {},
      libuv: [], workers: [], userLimits: {}, sharedObjects: [],
    }
    if (!api.excludeEnv) result.environmentVariables = { ...process.env }
    return result
  }
  function output(file, error, usage, signal) {
    if (file && typeof file === 'object') {
      error = file
      file = undefined
    }
    if (file !== undefined && typeof file !== 'string') invalidArgumentType('file', 'of type string', file)
    const name = file || api.filename || 'report.' + Date.now() + '.' + (++number) + '.json'
    const record = report(error, name, usage)
    if (signal) {
      record.header.event = signal
      record.header.trigger = 'Signal'
    }
    const data = JSON.stringify(record, null, api.compact ? 0 : 2) + '\n'
    const directory = api.directory
    const destination = name === 'stdout' || name === 'stderr' ? null : directory ? path.join(directory, name) : name
    if (destination == null) process[name].write(data)
    return { name, directory, destination, data }
  }
  // 只处理已授权目录内的普通打开失败。访问策略、同步转换和实际写入错误仍交给调用方。
  function openFailure(error, name, directory) {
    const errno = Math.abs(error.errno ?? os.constants.errno[error.code])
    if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) || !errno) throw error
    const where = directory ? ' directory: ' + directory : ''
    process.stderr.write('\nFailed to open Node.js report file: ' + name + where + ' (errno: ' + errno + ')\n')
    return ''
  }
  function started(name) {
    process.stderr.write('\nWriting Node.js report to file: ' + name + '\n')
  }
  function completed(name) {
    process.stderr.write('Node.js report completed\n')
    return name
  }
  const api = {
    writeReport(file, error) {
      const { name, directory, destination, data } = output(file, error)
      if (destination == null) return name
      let descriptor
      try {
        descriptor = fs.openSync(destination, 'w')
      } catch (cause) {
        return openFailure(cause, name, directory)
      }
      try {
        started(name)
        fs.writeFileSync(descriptor, data)
      } finally {
        fs.closeSync(descriptor)
      }
      return completed(name)
    },
    getReport(error) {
      return report(error)
    },
  }
  if (resources) alternateCall(api.getReport, async error => report(error, null, await counters()))
  async function writeReport(file, error, signal) {
    const { name, directory, destination, data } = output(file, error, await counters(), signal)
    if (destination == null) return name
    let handle
    try {
      handle = await fs.promises.open(destination, 'w')
    } catch (cause) {
      return openFailure(cause, name, directory)
    }
    try {
      started(name)
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
    return completed(name)
  }
  alternateCall(api.writeReport, (file, error) => writeReport(file, error))
  const settings = {
    directory: '', filename: '', compact: false, excludeNetwork: false, signal: 'SIGUSR2',
    reportOnFatalError: false, reportOnSignal: false, reportOnUncaughtException: false, excludeEnv: false,
  }
  function onSignal() {
    writeReport(undefined, { stack: '' }, settings.signal).catch(error => console.error(String(error)))
  }
  let pendingSnapshot
  function updateSnapshot() {
    const snapshot = settings.reportOnFatalError ? {
      record: report({ stack: '' }), compact: api.compact, filename: api.filename, directory: api.directory,
    } : null
    pendingSnapshot = request('fatalReport', [snapshot]).promise.catch(() => {})
    return pendingSnapshot
  }
  for (const [name, initial] of Object.entries(settings)) {
    const accessor = {
      get [name]() { return settings[name] },
      set [name](next) {
        const field = name.startsWith('reportOn') ? 'trigger' : name
        if (typeof next !== typeof initial) invalidArgumentType(field, 'of type ' + typeof initial, next)
        if (settings[name] === next) return
        if (name === 'signal' && !Object.hasOwn(os.constants.signals, next)) {
          throw failure(TypeError, 'ERR_UNKNOWN_SIGNAL', 'Unknown signal: ' + next)
        }
        const changeSignal = name === 'signal' || name === 'reportOnSignal'
        if (changeSignal && settings.reportOnSignal) process.off(settings.signal, onSignal)
        settings[name] = next
        if (changeSignal && settings.reportOnSignal) process.on(settings.signal, onSignal)
        if (name === 'reportOnFatalError' || settings.reportOnFatalError) updateSnapshot()
      },
    }
    Object.defineProperty(api, name, Object.getOwnPropertyDescriptor(accessor, name))
  }
  return {
    api,
    checkpoint() {
      if (settings.reportOnFatalError) return updateSnapshot()
      const last = pendingSnapshot
      pendingSnapshot = undefined
      return last
    },
  }
}

let capture
let capturedByDomain = false
let savedFlag = false

// domain 与普通回调共用捕获槽。域错误仍由现有的 _errorHandler 分发，避免再次交给普通回调。
export function resetCapture(report, domain = false) {
  capture = null
  capturedByDomain = domain
  const enabled = domain ? false : savedFlag
  if (report.reportOnUncaughtException !== enabled) report.reportOnUncaughtException = enabled
}

let exiting = false
let exited = false
export function uncaught(error, domain) {
  if (exited) return
  try {
    process.emit('uncaughtExceptionMonitor', error, 'uncaughtException')
    if (domain?._errorHandler?.(error)) return
    if (capture) capture(error)
    else if (!process.emit('uncaughtException', error, 'uncaughtException')) {
      if (process.report.reportOnUncaughtException) process.report.writeReport('stderr', error)
      if (uncaught.onFatal) uncaught.onFatal(error)
      else console.error(String(error))
    }
  } catch (failure) {
    if (!exited) console.error(String(failure))
  }
}

export function hasExited() {
  return exited
}

export function sessionProcess(process, os, fs, request, resources, coverage) {
  installSourceMaps(process)
  function stop(value, signal, trace) {
    if (!exited) {
      exited = true
      milestone('loopExit')
      const terminate = () => request.exit(value, signal, trace)
      if (coverage || request.flushWebStorage) {
        const failed = error => {
          try {
            console.error(error)
          } finally {
            terminate()
          }
        }
        try {
          coverage?.snapshot()
          const pending = request.flushWebStorage?.()
          const flushed = pending ? pending.then(() => coverage?.flush()) : coverage.flush()
          flushed.then(terminate, failed)
        } catch (error) {
          failed(error)
        }
      } else terminate()
    }
    throw new Error('Session exited')
  }
  installSignals(process, os, stop)
  let code
  const { api: report, checkpoint } = diagnostics(process, os, fs, request, resources)
  const config = Object.freeze({
    variables: Object.freeze({
      target_arch: process.arch, node_use_openssl: false,
      v8_enable_i18n_support: typeof Intl === 'object' ? 1 : 0,
    }),
    target_defaults: Object.freeze({ libraries: Object.freeze([]), include_dirs: Object.freeze([]) }),
  })
  Object.defineProperties(process, {
    config: { value: config, enumerable: true, configurable: true },
    report: { get: () => report, enumerable: true, configurable: true },
    exitCode: {
      enumerable: true,
      get: () => code,
      set(value) {
        if (value == null) {
          code = undefined
          return
        }
        if (typeof value === 'string' && value.length && !Number.isNaN(Number(value))) value = Number(value)
        if (typeof value !== 'number') invalidArgumentType('code', 'of type number', value)
        if (!Number.isSafeInteger(value)) {
          const integer = Number.isInteger(value)
          const expected = integer ? '>= -9007199254740991 && <= 9007199254740991' : 'an integer'
          const text = String(value)
          const received = integer ? text.replace(/([^-])(?=(?:.{3})+$)/g, '$1_') : text
          throw failure(RangeError, 'ERR_OUT_OF_RANGE',
            'The value of "code" is out of range. It must be ' + expected + '. Received ' + received)
        }
        code = value | 0
      },
    },
  })
  if (typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function') {
    let registrations
    Object.defineProperty(process, 'finalization', {
      enumerable: true, configurable: true,
      get: () => registrations ??= finalizers(process),
      set(value) {
        registrations = value
      },
    })
  }
  lazy(process, 'allowedNodeEnvironmentFlags', allowedEnvironmentFlags, true)
  Object.assign(process, {
    domain: null,
    hasUncaughtExceptionCaptureCallback: () => capture != null || capturedByDomain,
    setUncaughtExceptionCaptureCallback(fn) {
      if (fn === null) {
        resetCapture(report)
        return
      }
      if (typeof fn !== 'function') invalidArgumentType('fn', 'of type function or null', fn)
      if (capture || capturedByDomain) {
        throw failure(Error, 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET',
          '`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active')
      }
      capture = fn
      savedFlag = report.reportOnUncaughtException
      report.reportOnUncaughtException = false
    },
    exit(value) {
      if (arguments.length) process.exitCode = value
      if (!exiting) {
        exiting = true
        process.emit('exit', code ?? 0)
      }
      process.reallyExit(code ?? 0)
    },
    reallyExit(value = 0) {
      stop(value | 0)
    },
  })
  return checkpoint
}
