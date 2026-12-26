import path from 'path-browserify'
import { check } from './engine'
import { state } from './values'
import { virtualFiles } from './vfs'

export function sqliteFiles(sqlite, request, memory, fs) {
  const { capi: c } = sqlite
  const vfs = virtualFiles(sqlite, request.fileViews)
  const databases = new Map()
  const dirty = new Set()
  let writing
  let pending
  function disk(name) {
    if (!memory) return request
    const volume = request.volume?.(name)
    if (!volume) return
    return (operation, [action, , ...args]) => volume.call(operation, [action, name.slice(volume.point.length), ...args])
  }
  function fail(error) {
    const busy = error.message === 'SQLITE_BUSY' || error.message === 'SQLITE_BUSY_SNAPSHOT'
    const code = busy ? c[error.message] : c.SQLITE_CANTOPEN
    check(sqlite, null, code, busy ? 'database is locked' : 'unable to open database file')
  }
  function filename(file) {
    if (request.virtualPath) file = request.virtualPath(file)
    const relative = file.startsWith('/') ? file.slice(1) : process.cwd().slice(1) + '/' + file
    const normal = path.normalize(relative.replace(/^\/+/, ''))
    if (normal === '..' || normal.startsWith('../')) check(sqlite, null, c.SQLITE_CANTOPEN)
    return '/' + normal
  }
  function create(name, image, writable) {
    const entry = {
      name, count: 0, writable, version: image.version, disk: disk(name),
      file: vfs.add(name, image.data),
    }
    if (image.wal) vfs.add(name + '-wal', image.wal)
    request.volume?.(name)?.reflect?.(name, image.data)
    databases.set(name, entry)
    return entry
  }
  function memoryEntry(name, writable) {
    try {
      if (writable && !fs.existsSync(name)) fs.writeFileSync(name, new Uint8Array(), { flag: 'wx' })
      const data = Uint8Array.from(fs.readFileSync(name))
      const wal = fs.existsSync(name + '-wal') ? Uint8Array.from(fs.readFileSync(name + '-wal')) : undefined
      return create(name, { data, wal }, writable)
    } catch (error) {
      fail(error)
    }
  }
  // 每个已提交数据库只保留最新的待写版本。下一次打开、文件观察和脚本交付都要等待进行中的写入。
  async function flush(background = false) {
    while (writing || dirty.size) {
      if (!writing) {
        const entry = dirty.values().next().value
        dirty.delete(entry)
        const image = entry.image
        entry.image = undefined
        writing = entry.disk('sqliteImage', ['save', entry.name, entry.version, Buffer.from(image).toString('base64')])
          .promise.then(version => {
            entry.version = version
            writing = undefined
          }, error => {
            entry.failed = true
            dirty.delete(entry)
            fail(error)
          })
      }
      const current = writing
      try {
        await current
      } catch (error) {
        // 保留后台失败直到等待者收到错误。失效的是当前连接，其他目录和数据库仍可用。
        if (background) return
        if (writing === current) writing = undefined
        throw error
      }
    }
  }
  async function prepare(file, writable) {
    const name = filename(file)
    const host = disk(name)
    if (!host) return
    await flush()
    const current = databases.get(name)
    if (current && (!writable || current.writable)) return
    let image
    try {
      image = await host('sqliteImage', ['open', name, !writable]).promise
    } catch (error) {
      fail(error)
    }
    const existing = databases.get(name)
    if (existing) {
      if (writable) existing.writable = true
    } else {
      create(name, {
        version: image.version,
        data: Buffer.from(image.data, 'base64'),
        wal: image.wal ? Buffer.from(image.wal, 'base64') : undefined,
      }, writable)
    }
  }
  function attach(connection) {
    const name = filename(connection.file)
    const writable = !connection.flags.readOnly
    const entry = databases.get(name) ?? (!disk(name) && memoryEntry(name, writable))
    if (!entry) {
      throw Object.assign(new Error('File-backed SQLite requires a supported open call site'), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
    }
    if (entry.disk && writable && !entry.writable) check(sqlite, null, c.SQLITE_READONLY)
    entry.count++
    connection.entry = entry
    try {
      return new sqlite.oo1.DB(name, writable ? 'c' : 'r', vfs.name)
    } catch (error) {
      detach(connection)
      check(sqlite, null, error.resultCode ?? c.SQLITE_CANTOPEN, error.message)
    }
  }
  // 内存卷的路径和句柄都归卷管理。只更新和移除本连接组创建的同一个 inode。
  function syncJournal(entry, wal) {
    const name = entry.name + '-wal'
    const current = fs.lstatSync(name, { throwIfNoEntry: false })
    if (current && current.ino !== entry.journal) return
    if (!wal) {
      if (current) fs.unlinkSync(name)
      entry.journal = undefined
    } else if (wal.dirty) {
      fs.writeFileSync(name, wal.bytes.subarray(0, wal.length))
      entry.journal = fs.statSync(name).ino
    }
  }
  function committed(connection) {
    const { entry, db, flags } = connection
    if (!entry || flags.readOnly || !db || !c.sqlite3_get_autocommit(db)) return
    if (entry.failed) state('database snapshot was superseded')
    const wal = vfs.files.get(entry.name + '-wal')
    if (!entry.disk && !wal && entry.journal !== undefined) syncJournal(entry)
    if (!entry.file.dirty && !wal?.dirty) return
    if (c.sqlite3_txn_state(db, 'main') === c.SQLITE_TXN_WRITE) return
    // 通过 SQLite 导出一致视图，已提交的 WAL 帧已经合入映像，不把运行中的共享索引写入宿主目录。
    const bytes = c.sqlite3_js_db_export(db)
    if (!entry.disk) {
      fs.writeFileSync(entry.name, bytes)
      if (wal?.dirty) syncJournal(entry, wal)
    } else {
      entry.image = bytes
      request.volume?.(entry.name)?.reflect?.(entry.name, bytes)
      dirty.add(entry)
      // 服务的 socket 和 IPC 回调可以在脚本入口返回后继续提交，不能等到下一次求值才开始落盘。
      if (request.volume && !pending) {
        pending = true
        queueMicrotask(() => {
          pending = false
          flush(true)
        })
      }
    }
    entry.file.dirty = false
    if (wal) wal.dirty = false
  }
  function detach(connection) {
    const entry = connection.entry
    connection.entry = undefined
    if (!entry || --entry.count > 0) return
    databases.delete(entry.name)
    vfs.drop(entry.name)
    if (!entry.disk && entry.journal !== undefined) syncJournal(entry)
  }
  return { prepare, attach, committed, detach, flush }
}
