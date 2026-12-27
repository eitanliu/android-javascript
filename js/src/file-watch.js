import events from './events'
import path from 'path-browserify'
import { fileInteger, fileStats } from './file-metadata'
import { constructorNames } from './properties'
import { ResourceReference } from './resources'
import { installWatch } from './watch-api'

function validateListener(listener) {
  if (typeof listener !== 'function') {
    throw Object.assign(new TypeError('Expected a listener'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
}

export function fileWatches(request, filename, poll) {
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
    installStatWatch(fs, filename, poll, start)
  }
  return { attach, ready }
}

// 多次 watchFile 共享同一路径的轮询。保活只归 StatWatcher，计时器与后台 stat 不再单独延长会话。
export function installStatWatch(fs, filename, poll, start) {
  const watchers = new Map()
  const key = target => {
    const name = filename(target)
    return name.split('/').includes('..') ? name : path.resolve(process.cwd(), name)
  }
  class StatWatcher extends events {
    #reference = new ResourceReference('StatWatcher')
    #entry
    #previous
    #timer
    constructor(entry, persistent) {
      super()
      this.#entry = entry
      if (!persistent) this.unref()
      this.#reference.start()
      const initial = this.#poll()
      start?.(initial)
    }
    #schedule(delay) {
      // 轮询间隔是 uint32，但普通计时器超过 int32 最大值会改为 1 毫秒。
      const step = Math.min(delay, 0x7fffffff)
      this.#timer = setTimeout(() => {
        if (delay > step) this.#schedule(delay - step)
        else this.#poll()
      }, step).unref()
    }
    async #poll() {
      const entry = this.#entry
      if (!entry) return
      let current
      try {
        current = await poll(entry.name, entry.bigint)
      } catch (error) {
        if (!this.#entry) return
        if (error.code !== 'ENOENT') {
          this.stop()
          this.emit('error', error)
          return
        }
        current = fileStats({
          dev: 0, mode: 0, ino: 0, size: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, blksize: 0, blocks: 0,
          mtimeMs: 0, ctimeMs: 0, atimeMs: 0, birthtimeMs: 0,
        }, entry)
      }
      if (!this.#entry) return
      const previous = this.#previous
      this.#previous = current
      this.#schedule(entry.interval)
      const changed = previous
        ? ['mtimeMs', 'ctimeMs', 'size', 'ino', 'nlink', 'mode'].some(key => current[key] !== previous[key])
        : !current.nlink
      if (changed) this.emit('change', current, previous ?? current)
    }
    ref() {
      const entry = this.#entry
      if (entry && entry.refs < entry.limit) {
        if (entry.refs === 0) this.#reference.ref()
        entry.refs++
      }
      return this
    }
    unref() {
      const entry = this.#entry
      if (entry && entry.refs > 0) {
        entry.refs--
        if (entry.refs === 0) this.#reference.unref()
      }
      return this
    }
    stop() {
      if (!this.#entry) return
      watchers.delete(this.#entry.name)
      this.#entry = undefined
      clearTimeout(this.#timer)
      process.nextTick(() => this.emit('stop'))
      this.#reference.stop()
    }
  }
  StatWatcher.prototype.start = () => {}
  for (const key of ['stop', 'ref', 'unref']) Object.defineProperty(StatWatcher.prototype, key, { enumerable: true })
  fs.watchFile = function watchFile(target, options, listener) {
    const name = key(target)
    if (!options || typeof options !== 'object') {
      listener = options
      options = undefined
    }
    validateListener(listener)
    let entry = watchers.get(name)
    if (entry) {
      entry.refs++
      entry.limit++
    } else {
      const { interval, persistent, bigint } = { interval: 5007, persistent: true, ...options }
      fileInteger('interval', interval, 0, 0xffffffff)
      entry = { name, interval, bigint, refs: 1, limit: 1 }
      entry.watcher = new StatWatcher(entry, persistent)
      watchers.set(name, entry)
    }
    return entry.watcher.on('change', listener)
  }
  fs.unwatchFile = function unwatchFile(target, listener) {
    const entry = watchers.get(key(target))
    if (!entry) return
    const watcher = entry.watcher
    if (typeof listener === 'function') {
      const count = watcher.listenerCount('change')
      watcher.off('change', listener)
      if (watcher.listenerCount('change') < count) {
        entry.limit--
        watcher.unref()
      }
    } else watcher.removeAllListeners('change')
    if (watcher.listenerCount('change') === 0) watcher.stop()
  }
  constructorNames({ StatWatcher, watchFile: fs.watchFile, unwatchFile: fs.unwatchFile })
}
