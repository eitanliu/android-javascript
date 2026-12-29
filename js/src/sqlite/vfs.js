// SQLite 的 VFS 方法必须同步返回。一个 isolate 的连接共用文件页、文件锁和 WAL 索引。
export function virtualFiles(sqlite, views) {
  const { capi: c, wasm: w } = sqlite
  const files = new Map()
  const opened = new Map()
  const io = new c.sqlite3_io_methods()
  const vfs = new c.sqlite3_vfs()
  const base = new c.sqlite3_vfs(c.sqlite3_vfs_find(0))
  const name = 'session'
  const sharedLock = 4
  const unlock = 1

  function add(path, bytes = new Uint8Array()) {
    const file = {
      path, bytes, length: bytes.length,
      locks: new Map(), regions: new Map(), users: new Set(), slots: new Map(),
    }
    if (path) files.set(path, file)
    return file
  }
  function remove(key) {
    files.get(key)?.unlink?.()
    files.delete(key)
  }
  function resize(file, size) {
    if (file.bytes.length < size) {
      const bytes = new Uint8Array(Math.max(size, file.bytes.length * 2))
      bytes.set(file.bytes.subarray(0, file.length))
      file.bytes = bytes
    } else if (size > file.length) file.bytes.fill(0, file.length, size)
    file.length = size
    file.dirty = true
    if (file.unlink) file.modified = Date.now()
  }
  function destroy(file) {
    for (const pointer of file.regions.values()) w.dealloc(pointer)
    file.regions.clear()
    file.slots.clear()
  }
  function unmap(file, handle, remove) {
    file.users.delete(handle)
    for (const locks of file.slots.values()) locks.delete(handle)
    if (remove && !file.users.size) destroy(file)
  }

  io.$iVersion = 2
  const methods = {
    xClose(handle) {
      const { file, flags } = opened.get(handle)
      unmap(file, handle, false)
      file.locks.delete(handle)
      opened.delete(handle)
      if (flags & c.SQLITE_OPEN_DELETEONCLOSE) remove(file.path)
      return 0
    },
    xRead(handle, out, size, at) {
      const { file } = opened.get(handle)
      const offset = Number(at)
      const count = Math.max(0, Math.min(size, file.length - offset))
      const heap = w.heap8u()
      heap.set(file.bytes.subarray(offset, offset + count), out)
      if (count === size) return 0
      heap.fill(0, out + count, out + size)
      return c.SQLITE_IOERR_SHORT_READ
    },
    xWrite(handle, input, size, at) {
      const { file, flags } = opened.get(handle)
      if (flags & c.SQLITE_OPEN_READONLY) return c.SQLITE_READONLY
      const offset = Number(at)
      if (offset + size > file.length) resize(file, offset + size)
      file.bytes.set(w.heap8u().subarray(input, input + size), offset)
      file.dirty = true
      if (file.unlink) file.modified = Date.now()
      return 0
    },
    xTruncate(handle, length) {
      resize(opened.get(handle).file, Number(length))
      return 0
    },
    xFileSize(handle, out) {
      w.poke64(out, BigInt(opened.get(handle).file.length))
      return 0
    },
    xSync() { return 0 },
    xLock(handle, needed) {
      const { locks } = opened.get(handle).file
      for (const [other, held] of locks) {
        if (other === handle || held === c.SQLITE_LOCK_NONE) continue
        if (needed === c.SQLITE_LOCK_EXCLUSIVE || held >= c.SQLITE_LOCK_PENDING ||
            needed >= c.SQLITE_LOCK_RESERVED && held >= c.SQLITE_LOCK_RESERVED) return c.SQLITE_BUSY
      }
      locks.set(handle, needed)
      return 0
    },
    xUnlock(handle, mode) {
      opened.get(handle).file.locks.set(handle, mode)
      return 0
    },
    xCheckReservedLock(handle, out) {
      const { locks } = opened.get(handle).file
      w.poke32(out, +Array.from(locks.values()).some(mode => mode >= c.SQLITE_LOCK_RESERVED))
      return 0
    },
    xFileControl(handle, op, arg) {
      if (op !== c.SQLITE_FCNTL_LOCKSTATE) return c.SQLITE_NOTFOUND
      w.poke32(arg, opened.get(handle).file.locks.get(handle) ?? c.SQLITE_LOCK_NONE)
      return 0
    },
    xSectorSize() { return 4096 },
    xDeviceCharacteristics() { return 0 },
    xShmMap(handle, region, size, extend, out) {
      const file = opened.get(handle).file
      file.users.add(handle)
      if (extend && !file.regions.has(region)) {
        const pointer = w.alloc(size)
        w.heap8u().fill(0, pointer, pointer + size)
        file.regions.set(region, pointer)
      }
      w.pokePtr(out, file.regions.get(region) ?? 0)
      return 0
    },
    xShmLock(handle, start, count, flags) {
      const { slots } = opened.get(handle).file
      const shared = !!(flags & sharedLock)
      if (!(flags & unlock)) {
        for (let index = start; index < start + count; index++) {
          for (const [other, reading] of slots.get(index) ?? []) {
            if (other !== handle && (!reading || !shared)) return c.SQLITE_BUSY
          }
        }
      }
      for (let index = start; index < start + count; index++) {
        if (flags & unlock) slots.get(index)?.delete(handle)
        else {
          if (!slots.has(index)) slots.set(index, new Map())
          slots.get(index).set(handle, shared)
        }
      }
      return 0
    },
    // 所有连接同步执行在同一个 JS 线程，WASM 线性内存对这些连接始终可见。
    xShmBarrier() {},
    xShmUnmap(handle, remove) {
      unmap(opened.get(handle).file, handle, remove)
      return 0
    },
  }
  vfs.$iVersion = 2
  vfs.$szOsFile = c.sqlite3_file.structInfo.sizeof
  vfs.$mxPathname = base.$mxPathname
  vfs.$xRandomness = base.$xRandomness
  vfs.$xCurrentTime = base.$xCurrentTime
  vfs.$xCurrentTimeInt64 = base.$xCurrentTimeInt64
  base.dispose()
  const callbacks = {
    xFullPathname(_, file, size, dest) {
      return w.cstrncpy(dest, file, size) < size ? 0 : c.SQLITE_CANTOPEN
    },
    xAccess(_, file, flags, out) {
      w.poke32(out, +files.has(w.cstrToJs(file)))
      return 0
    },
    xDelete(_, file) {
      remove(w.cstrToJs(file))
      return 0
    },
    xOpen(_, path, handle, flags, out) {
      const key = path ? w.cstrToJs(path) : null
      let file = files.get(key)
      if (!file) {
        // 主文件必须已通过文件系统打开。SQLite 自行管理临时文件和日志。
        if (flags & c.SQLITE_OPEN_MAIN_DB || !(flags & c.SQLITE_OPEN_CREATE)) return c.SQLITE_CANTOPEN
        file = add(key)
        if (key && (flags & c.SQLITE_OPEN_WAL)) file.unlink = views?.attach(key, file)
      }
      opened.set(handle, { file, flags })
      w.pokePtr(handle, io.pointer)
      if (out) w.poke32(out, flags)
      return 0
    },
    xSleep() { return 0 },
  }
  sqlite.vfs.installVfs({ io: { struct: io, methods }, vfs: { name, struct: vfs, methods: callbacks } })
  return {
    name, add, files,
    drop(key) {
      const file = files.get(key)
      if (file) destroy(file)
      remove(key)
      remove(key + '-wal')
      remove(key + '-journal')
    },
  }
}
