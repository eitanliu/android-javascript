import events from './events'
import path from 'path-browserify'
import { fileStats } from './file-metadata'
import { installWatch } from './watch-api'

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
      const task = request('watch', args)
      task.unref()
      return await task.promise
    } catch (error) {
      error.syscall = 'watch'
      if (/^E[A-Z0-9_]+$/.test(error.message)) error.code = error.message
      else if (/denied|Outside|Symbolic/.test(error.message)) error.code = 'EACCES'
      throw error
    }
  }

  function subscribe(target, recursive, change, fail, close) {
    let id
    let stopped = false
    function release() {
      stopped = true
      if (id === undefined) return
      call('close', id).catch(fail)
      id = undefined
    }
    async function listen() {
      try {
        id = await start(call('start', target, recursive))
        while (!stopped) {
          const batch = await call('next', id)
          if (batch == null) {
            close()
            break
          }
          for (const { eventType, filename } of batch) {
            if (stopped) break
            change(eventType, filename)
          }
        }
      } catch (error) {
        if (!stopped) fail(error)
      } finally {
        // start 尚未返回时也可能发生取消，收到实际编号后仍需关闭宿主监听。
        release()
      }
    }
    listen()
    return release
  }

  function attach(fs) {
    installWatch(fs, filename, subscribe)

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
