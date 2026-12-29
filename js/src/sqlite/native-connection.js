import { databasePath, limitNames, limitValue, state } from './values'

function reply(data) {
  if (data.error === undefined) return data
  const { code = 'ERR_SQLITE_ERROR', errcode, errstr } = data
  const Type = code === 'ERR_INVALID_ARG_VALUE' ? TypeError : Error
  throw Object.assign(new Type(data.error), { code, errcode, errstr })
}

function cannotOpen() {
  reply({ error: 'unable to open database file', errcode: 14, errstr: 'unable to open database file' })
}

function databaseLimits(connection) {
  function range(i) {
    if (!connection.id) state('database is not open')
    return connection.ranges[i]
  }
  const limits = {}
  limitNames.forEach((key, i) => Object.defineProperty(limits, key, {
    enumerable: true,
    get() { return range(i)[2] },
    set(value) {
      const current = range(i)
      current[2] = Math.min(current[1], Math.max(current[0], limitValue(value)))
      connection.send('limit', i, current[2]).catch(error => process.emitWarning(error))
    },
  }))
  return limits
}

// 内存 VFS 在原生端保存活动页和 WAL。文件接口只更新该连接组创建的日志，不覆盖同名替换文件。
function syncJournal(fs, entry, wal) {
  const name = entry.name + '-wal'
  const current = fs.lstatSync(name, { throwIfNoEntry: false })
  if (current && current.ino !== entry.journal) return
  if (wal === undefined) {
    if (current) fs.unlinkSync(name)
    entry.journal = undefined
  } else {
    fs.writeFileSync(name, Buffer.from(wal, 'base64'))
    entry.journal = fs.statSync(name).ino
  }
}

export function connectionFactory(request, system, fs, handlers) {
  const volumes = new Map()

  return function create(file, flags) {
    let tail = Promise.resolve()
    let entry
    const connection = {
      flags, id: 0, transaction: false, references: new Map(),
      async open() {
        if (connection.id) state('database is already open')
        const name = databasePath(request, file)
        if (!name) cannotOpen()
        const limits = limitNames.map(key => flags.limits[key] ?? null)
        const memory = system.memoryFileSystem && name !== ':memory:' && !request.volume?.(name)
        let image
        if (memory) {
          try {
            if (!flags.readOnly && !fs.existsSync(name)) fs.writeFileSync(name, new Uint8Array(), { flag: 'wx' })
            image = fs.readFileSync(name).toString('base64')
          } catch {
            cannotOpen()
          }
        }
        const data = reply(await handlers.send(['open', name, flags, limits, image]))
        connection.id = data.id
        connection.location = name === ':memory:' ? null : name
        connection.ranges = data.limits
        connection.limits ??= databaseLimits(connection)
        if (memory) {
          entry = volumes.get(name) ?? { name, count: 0 }
          entry.count++
          volumes.set(name, entry)
        }
      },
      send(action, ...args) {
        const id = connection.id
        const operation = tail.then(async () => {
          const result = reply(await handlers.send([action, id, ...args]))
          if (result.transaction !== undefined) connection.transaction = result.transaction
          if (entry && result.image !== undefined) {
            fs.writeFileSync(entry.name, Buffer.from(result.image, 'base64'))
            syncJournal(fs, entry, result.wal)
          }
          return result.value
        })
        tail = operation.catch(() => {})
        return operation
      },
      async close() {
        await connection.send('close')
        for (const id of connection.references.values()) handlers.remove(id)
        connection.references.clear()
        connection.id = 0
        connection.transaction = false
        if (entry && --entry.count === 0) {
          volumes.delete(entry.name)
          if (entry.journal !== undefined) syncJournal(fs, entry)
        }
        entry = undefined
      },
    }
    return connection
  }
}
