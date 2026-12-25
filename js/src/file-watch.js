import events from './events'
import path from 'path-browserify'
import { fileStats } from './file-metadata'

function validateListener(listener) {
  if (typeof listener !== 'function') {
    throw Object.assign(new TypeError('Expected a listener'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
}

class Watcher extends events {
  constructor(options) {
    super()
    this.referenced = options.persistent !== false
    this.closed = false
  }
  ref() {
    this.referenced = true
    return this
  }
  unref() {
    this.referenced = false
    return this
  }
}

export function fileWatches(request, filename) {
  const statWatchers = new Map()
  const starting = new Set()

  function start(promise) {
    starting.add(promise)
    const ready = () => starting.delete(promise)
    promise.then(ready, ready)
    return promise
  }

  // 注册用异步端口完成。先等注册，再提交紧随 watch 调用的写操作，避免丢失第一个事件。
  async function ready() {
    if (starting.size) await Promise.allSettled([...starting])
  }

  async function call(...args) {
    try {
      return await request('watch', args).promise
    } catch (error) {
      error.syscall = 'watch'
      if (/^E[A-Z0-9_]+$/.test(error.message)) error.code = error.message
      else if (/denied|Outside|Symbolic/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }

  class FSWatcher extends Watcher {
    #id
    #signal
    #abort = () => this.close()
    constructor(target, options) {
      super(options)
      this.#signal = options.signal
      if (this.#signal?.aborted) {
        queueMicrotask(this.#abort)
        return
      }
      this.#signal?.addEventListener('abort', this.#abort, { once: true })
      this.#listen(target, options)
    }
    async #listen(target, { recursive, encoding = 'utf8' }) {
      try {
        this.#id = await start(call('start', target, !!recursive))
        if (this.closed) return
        while (!this.closed) {
          const batch = await call('next', this.#id)
          if (batch == null) break
          for (const { eventType, filename } of batch) {
            if (this.closed) break
            const bytes = Buffer.from(filename)
            this.emit('change', eventType, encoding === 'buffer' ? bytes : bytes.toString(encoding))
          }
        }
      } catch (error) {
        if (!this.closed) this.emit('error', error)
      } finally {
        this.close()
        this.#release()
      }
    }
    #release() {
      if (this.#id == null) return
      call('close', this.#id).catch(error => this.emit('error', error))
      this.#id = undefined
    }
    close() {
      if (this.closed) return
      this.closed = true
      this.#signal?.removeEventListener('abort', this.#abort)
      this.#release()
      queueMicrotask(() => this.emit('close'))
    }
    [Symbol.dispose]() {
      this.close()
    }
  }

  function attach(fs) {
    fs.watch = (target, options, listener) => {
      if (typeof options === 'function') {
        listener = options
        options = undefined
      }
      if (listener != null) validateListener(listener)
      const opts = typeof options === 'string' ? { encoding: options } : options ?? {}
      if (opts.encoding && opts.encoding !== 'buffer' && !Buffer.isEncoding(opts.encoding)) {
        throw Object.assign(new TypeError('Unknown encoding'), { code: 'ERR_INVALID_ARG_VALUE' })
      }
      const watcher = new FSWatcher(filename(target), opts)
      if (listener) watcher.on('change', listener)
      return watcher
    }
    fs.promises.watch = async function *(target, options = {}) {
      const watcher = fs.watch(target, options)
      try {
        for await (const [eventType, filename] of events.on(watcher, 'change', { signal: options.signal, close: ['close'] })) {
          yield { eventType, filename }
        }
      } finally {
        watcher.close()
      }
    }

    class StatWatcher extends Watcher {
      #previous
      #timer
      constructor(name, options) {
        super(options)
        this.name = name
        this.interval = options.interval ?? 5007
        this.bigint = options.bigint
        start(this.#poll())
      }
      async #poll() {
        let current
        try {
          current = await fs.promises.stat(this.name, { bigint: this.bigint })
        } catch (error) {
          if (error.code !== 'ENOENT') {
            this.stop()
            this.emit('error', error)
            return
          }
          current = fileStats({
            mode: 0, ino: 0, size: 0, nlink: 0, mtimeMs: 0, ctimeMs: 0, atimeMs: 0, birthtimeMs: 0,
          }, { bigint: this.bigint })
        }
        if (this.closed) return
        const previous = this.#previous
        this.#previous = current
        this.#timer = setTimeout(() => this.#poll(), this.interval)
        const changed = previous
          ? ['mtimeMs', 'ctimeMs', 'size', 'ino', 'nlink', 'mode'].some(key => current[key] !== previous[key])
          : !current.nlink
        if (changed) this.emit('change', current, previous ?? current)
      }
      stop() {
        if (this.closed) return
        this.closed = true
        statWatchers.delete(this.name)
        clearTimeout(this.#timer)
        queueMicrotask(() => this.emit('stop'))
      }
    }
    const key = target => {
      const name = filename(target)
      return name.split('/').includes('..') ? name : path.resolve('/', name)
    }
    fs.watchFile = (target, options, listener) => {
      if (typeof options === 'function') {
        listener = options
        options = undefined
      }
      validateListener(listener)
      const name = key(target)
      const watcher = statWatchers.get(name) ?? new StatWatcher(name, options ?? {})
      statWatchers.set(name, watcher)
      return watcher.on('change', listener)
    }
    fs.unwatchFile = (target, listener) => {
      const watcher = statWatchers.get(key(target))
      if (!watcher) return
      if (typeof listener === 'function') watcher.off('change', listener)
      else watcher.removeAllListeners('change')
      if (watcher.listenerCount('change') === 0) watcher.stop()
    }
  }
  return { attach, ready }
}
