import path from 'path-browserify'
import { installSourceMaps } from './source-maps'
import { alternateCall, operationTarget } from './host-sync'
import { installSignals } from './signals'
import { milestone } from './diagnostics'
import { lazy } from './properties'
import { failure, invalidArgumentType } from './platform-operations'

function invalid(name, code = 'ERR_INVALID_ARG_TYPE') {
  throw Object.assign(new TypeError('Invalid ' + name), { code })
}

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
  function register(event, value, callback) {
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
  return {
    register: (value, fn) => register('exit', value, fn),
    registerBeforeExit: (value, fn) => register('beforeExit', value, fn),
    unregister(value) {
      for (const { items } of subscriptions.values()) {
        for (const item of items) if (item.ref.deref() === value) remove(item)
      }
    },
  }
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
    } else if (!error || typeof error !== 'object' || Array.isArray(error)) invalid('err')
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
    if (file !== undefined && typeof file !== 'string') invalid('file')
    const name = file || api.filename || 'report.' + Date.now() + '.' + (++number) + '.json'
    const record = report(error, name, usage)
    if (signal) {
      record.header.event = signal
      record.header.trigger = 'Signal'
    }
    const data = JSON.stringify(record, null, api.compact ? 0 : 2) + '\n'
    const destination = name === 'stdout' || name === 'stderr' ? null : api.directory ? path.join(api.directory, name) : name
    if (destination == null) process[name].write(data)
    return { name, destination, data }
  }
  const api = {
    getReport: error => report(error),
    writeReport(file, error) {
      const { name, destination, data } = output(file, error)
      if (destination != null) fs.writeFileSync(destination, data)
      return name
    },
  }
  if (resources) alternateCall(api.getReport, async error => report(error, null, await counters()))
  async function writeReport(file, error, signal) {
    const { name, destination, data } = output(file, error, await counters(), signal)
    if (destination != null) await operationTarget(fs.writeFileSync)(destination, data)
    return name
  }
  alternateCall(api.writeReport, (file, error) => writeReport(file, error))
  let signal = 'SIGUSR2'
  let enabled = false
  function onSignal() {
    writeReport(undefined, { stack: '' }, signal).catch(error => console.error(String(error)))
  }
  let fatalEnabled = false
  let pendingSnapshot
  function updateSnapshot() {
    const snapshot = fatalEnabled ? {
      record: report({ stack: '' }), compact: api.compact, filename: api.filename, directory: api.directory,
    } : null
    pendingSnapshot = request('fatalReport', [snapshot]).promise.catch(() => {})
    return pendingSnapshot
  }
  Object.defineProperties(api, {
    reportOnFatalError: {
      configurable: true, enumerable: true,
      get: () => fatalEnabled,
      set(value) {
        if (typeof value !== 'boolean') invalid('reportOnFatalError')
        if (fatalEnabled === value) return
        fatalEnabled = value
        updateSnapshot()
      },
    },
    signal: {
      enumerable: true, configurable: true,
      get: () => signal,
      set(value) {
        if (typeof value !== 'string') invalid('signal')
        if (!Object.hasOwn(os.constants.signals, value)) invalid('signal', 'ERR_UNKNOWN_SIGNAL')
        if (signal === value) return
        if (enabled) process.off(signal, onSignal)
        signal = value
        if (enabled) process.on(signal, onSignal)
      },
    },
    reportOnSignal: {
      enumerable: true, configurable: true,
      get: () => enabled,
      set(value) {
        if (typeof value !== 'boolean') invalid('reportOnSignal')
        if (enabled === value) return
        enabled = value
        if (enabled) process.on(signal, onSignal)
        else process.off(signal, onSignal)
      },
    },
  })
  for (const [name, initial] of Object.entries({
    directory: '', filename: '', compact: false, excludeNetwork: false, excludeEnv: false, reportOnUncaughtException: false,
  })) {
    let value = initial
    Object.defineProperty(api, name, {
      enumerable: true,
      get: () => value,
      set(next) {
        if (typeof next !== typeof initial) invalid(name)
        value = next
        if (fatalEnabled) updateSnapshot()
      },
    })
  }
  return {
    api,
    checkpoint() {
      if (fatalEnabled) return updateSnapshot()
      const last = pendingSnapshot
      pendingSnapshot = undefined
      return last
    },
  }
}

// 没有 Node 启动器或 NODE_OPTIONS 解析器，因此没有可注入会话的启动标志。
class EnvironmentFlags extends Set {
  add() {
    return this
  }
  delete() {
    return false
  }
  clear() {}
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
      if (coverage) {
        const failed = error => {
          try {
            console.error(error)
          } finally {
            terminate()
          }
        }
        try {
          coverage.snapshot()
          coverage.flush().then(terminate, failed)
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
  lazy(process, 'allowedNodeEnvironmentFlags', () => Object.freeze(new EnvironmentFlags()), true)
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
