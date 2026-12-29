import events from './events'
import picomatch from 'picomatch/posix.js'
import { inspect } from 'node-inspect-extracted'
import { fileInteger } from './file-metadata'
import { addAbortListener } from './event-target'
import { invalidArgumentType } from './platform-operations'
import { ResourceReference } from './resources'
import { constructorNames } from './properties'

function invalid(name, value, reason) {
  const title = name.startsWith('options.') ? 'property' : 'argument'
  throw Object.assign(new TypeError("The " + title + " '" + name + "' " + reason + '. Received ' + inspect(value)), {
    code: 'ERR_INVALID_ARG_VALUE',
  })
}

function checkSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal !== 'object' || !('aborted' in signal))) {
    invalidArgumentType('options.signal', 'an instance of AbortSignal', signal)
  }
}

function abortError(signal) {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
    name: 'AbortError', code: 'ABORT_ERR',
  })
}

function ignoreMatcher(ignore) {
  if (ignore == null) return
  const array = Array.isArray(ignore)
  const tests = Array.from(array ? ignore : [ignore], (pattern, index) => {
    const name = array ? 'options.ignore[' + index + ']' : 'options.ignore'
    if (typeof pattern === 'function') return pattern
    if (pattern instanceof RegExp) return value => RegExp.prototype.exec.call(pattern, value) !== null
    if (typeof pattern !== 'string') invalidArgumentType(name, 'one of type string or function or an instance of RegExp', pattern)
    if (!pattern) invalid(name, pattern, 'must be a non-empty string')
    const glob = pattern.replaceAll('\\', '/')
    const match = picomatch(glob, { nonegate: true, basename: !glob.includes('/') })
    return value => match(String(value))
  })
  return filename => tests.some(test => test(filename))
}

function checkEncoding(encoding, allowBuffer) {
  if (encoding && !(allowBuffer && encoding === 'buffer') && !Buffer.isEncoding(encoding)) {
    invalid('encoding', encoding, 'is invalid encoding')
  }
}

// 两种文件源都由公开监听器持有存活引用。后台等待、定时器与数据源本身不能额外保活。
class FSWatcher extends events {
  #reference = new ResourceReference('FSEventWrap')
  #stop
  #subscription
  #closed = false

  constructor(subscribe, file, original, options, ignore) {
    super()
    const { persistent = true, recursive = false, encoding, signal, throwIfNoEntry = true } = options
    const change = (eventType, name) => {
      if (this.#closed) return
      let value = name
      if (name != null && encoding && encoding !== 'utf8') {
        const bytes = Buffer.from(name)
        value = encoding === 'buffer' ? bytes : bytes.toString(encoding)
      }
      if (value == null || !ignore?.(value)) this.emit('change', eventType, value)
    }
    const fail = error => {
      if (this.#closed) return
      error.syscall = 'watch'
      error.filename = original
      error.path = original
      if (!throwIfNoEntry && error.code === 'ENOENT') {
        this.#reference.stop()
        return
      }
      this.close()
      this.emit('error', error)
    }
    try {
      this.#stop = subscribe(file, !!recursive, change, fail, () => this.close())
      if (!persistent) this.#reference.unref()
      this.#reference.start()
    } catch (error) {
      if (throwIfNoEntry || error.code !== 'ENOENT') throw error
    }
    if (signal) {
      try {
        this.#subscription = addAbortListener(signal, () => this.close())
      } catch (error) {
        this.close()
        throw error
      }
    }
  }

  ref() {
    this.#reference.ref()
    return this
  }
  unref() {
    this.#reference.unref()
    return this
  }
  close() {
    if (this.#closed) return
    this.#closed = true
    this.#subscription?.[Symbol.dispose]()
    this.#reference.stop()
    this.#stop?.()
    this.#stop = undefined
    process.nextTick(() => this.emit('close'))
  }
  [Symbol.dispose]() {
    this.close()
  }
}

// Node 保留 start 供旧调用方使用。实际订阅在 watch 创建实例时就已完成。
FSWatcher.prototype.start = () => {}
for (const key of ['close', 'ref', 'unref']) Object.defineProperty(FSWatcher.prototype, key, { enumerable: true })

export function installWatch(fs, filename, subscribe) {
  constructorNames({ FSWatcher })
  fs.watch = function watch(target, options, listener) {
    if (typeof options === 'function') {
      listener = options
      options = undefined
    }
    if (typeof options === 'string') options = { encoding: options }
    options ??= {}
    if (typeof options !== 'object') invalidArgumentType('options', 'one of type string or object', options)
    checkEncoding(options.encoding, true)
    checkSignal(options.signal)
    const file = filename(target)
    const ignore = ignoreMatcher(options.ignore)
    if (listener && typeof listener !== 'function') invalidArgumentType('listener', 'of type function', listener)
    const watcher = new FSWatcher(subscribe, file, target, options, ignore)
    if (listener) watcher.on('change', listener)
    return watcher
  }

  // 异步生成器把路径和选项检查推迟到首次 next()。先验证参数，再检查已取消的信号，最后才注册监听。
  fs.promises.watch = async function* watch(target, options = {}) {
    const file = filename(target)
    if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
    const { persistent = true, recursive = false, encoding = 'utf8', maxQueue = 2048, overflow = 'ignore', signal, ignore } = options
    if (typeof persistent !== 'boolean') invalidArgumentType('options.persistent', 'of type boolean', persistent)
    if (typeof recursive !== 'boolean') invalidArgumentType('options.recursive', 'of type boolean', recursive)
    fileInteger('options.maxQueue', maxQueue, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    if (overflow !== 'ignore' && overflow !== 'error') invalid('options.overflow', overflow, "must be one of: 'ignore', 'error'")
    checkSignal(signal)
    const filter = ignoreMatcher(ignore)
    checkEncoding(encoding, false)
    if (signal?.aborted) throw abortError(signal)

    const watcher = new FSWatcher(subscribe, file, target, { persistent, recursive, encoding }, filter)
    const queue = []
    let wake = Promise.withResolvers()
    let ended = false
    let subscription
    function finish() {
      ended = true
      wake.resolve()
    }
    function failure(error) {
      queue.push(error)
      finish()
    }
    function enqueue(eventType, name) {
      if (queue.length < maxQueue) {
        queue.push({ __proto__: null, eventType, filename: name })
      } else if (overflow === 'error') {
        queue.length = 0
        queue.push(Object.assign(new Error('fs.watch() queued more than ' + maxQueue + ' events'), {
          code: 'ERR_FS_WATCH_QUEUE_OVERFLOW',
        }))
      } else {
        process.emitWarning('fs.watch maxQueue exceeded')
        return
      }
      wake.resolve()
    }
    try {
      watcher.on('change', enqueue)
      watcher.once('error', failure)
      watcher.once('close', finish)
      if (signal) subscription = addAbortListener(signal, () => {
        watcher.close()
        finish()
      })
      for (;;) {
        await wake.promise
        // 取消发生在 yield 期间时，先交付已经排队的通知或错误。
        while (queue.length) {
          const item = queue.shift()
          if (item instanceof Error) throw item
          yield item
        }
        if (signal?.aborted) throw abortError(signal)
        if (ended) return
        wake = Promise.withResolvers()
      }
    } finally {
      subscription?.[Symbol.dispose]()
      watcher.off('change', enqueue)
      watcher.off('error', failure)
      watcher.off('close', finish)
      watcher.close()
    }
  }
  constructorNames({ watch: fs.watch })
  constructorNames({ watch: fs.promises.watch })
}

export function installVolumeWatch(fs, rawPath) {
  const watch = fs.watch
  // 卷内实现的构造器不是 node:fs 的公开入口。watch 与 watchFile 仍从各自的工厂创建对象。
  delete fs.FSWatcher
  delete fs.StatWatcher
  installWatch(fs, rawPath, (file, recursive, change, fail, close) => {
    const source = watch(file, { recursive, persistent: false })
    source.on('change', change)
    source.once('error', fail)
    source.once('close', close)
    return () => source.close()
  })
}
