import path from 'path-browserify'
import { sessionBuiltin } from './bindings'

// 文件访问始终走会话自己的 fs，只有显式授权的目录或内存卷可用。
export function historyFile(server, filename, ready, prior) {
  const fs = sessionBuiltin('node:fs/promises')
  let handle
  let timer
  let closed = false
  let revision = 0
  let replaced = false
  let pending = prior ?? Promise.resolve()

  async function save(text) {
    const bytes = Buffer.from(text)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (!bytesWritten) throw new Error('History write made no progress')
      offset += bytesWritten
    }
    // Node 24.24.0 后续从偏移 0 覆写较短的历史时会留下旧尾部。这里截短到当前字节数，避免保留已删除的记录。
    await handle.truncate(bytes.length)
  }

  async function release() {
    const file = handle
    handle = undefined
    if (file) await file.close().catch(() => {})
  }

  function reportFailure() {
    server.output.write('\nError: Could not open history file.\nREPL session history will not be persisted.\n')
  }

  function flush(history = server.history) {
    clearTimeout(timer)
    timer = undefined
    const text = history.join('\n')
    const current = revision
    pending = pending.then(async () => {
      if (!handle) return
      try {
        await save(text)
      } catch {
        server.off('line', schedule)
        await release()
        if (!closed) reportFailure()
      }
      if (!replaced && current === revision) {
        server.isFlushing = false
        server.emit('flushHistory')
      }
    })
  }

  function schedule() {
    if (closed || !handle) return
    revision++
    server.isFlushing = true
    clearTimeout(timer)
    timer = setTimeout(flush, 15)
  }

  async function initialize() {
    if (closed) return
    try {
      const file = filename || path.join(sessionBuiltin('node:os').homedir(), '.node_repl_history')
      const created = await fs.open(file, 'a+', 0o600)
      await created.close()
      if (closed) return
      const text = await fs.readFile(file, 'utf8')
      if (closed) return
      const loaded = text ? text.split(/\r?\n+/, server.historySize) : []
      // 输入流可能没有实现暂停。保留读取期间添加的记录，较新的条目优先。
      if (server.history.length) {
        for (const line of loaded) server.history.push(line)
        if (server.history.length > server.historySize) server.history.splice(server.historySize)
      } else server.history = loaded
      handle = await fs.open(file, 'r+')
      if (closed) return
      await save(server.history.join('\n'))
    } catch {
      await release()
      if (!closed) reportFailure()
    }
    if (closed) return
    if (handle) {
      server.on('line', schedule)
      server.emit('flushHistory')
    }
    if (!closed) {
      server.resume()
      ready(null, server)
    }
  }

  return {
    start() {
      server.pause()
      if (!closed) pending = pending.then(initialize)
    },
    close(previousHistory) {
      if (closed) return pending
      closed = true
      replaced = previousHistory !== undefined
      server.off('line', schedule)
      if (timer !== undefined) flush(previousHistory)
      pending = pending.finally(release)
      return pending
    },
  }
}
