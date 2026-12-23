// 日期在首次访问时缓存到实例，后续赋值只影响该份统计结果。
export function statDates(Stats) {
  for (const key of ['atime', 'mtime', 'ctime', 'birthtime']) {
    Object.defineProperty(Stats.prototype, key, {
      enumerable: true, configurable: true,
      get() {
        const value = new Date(Math.round(Number(this[key + 'Ms'])))
        this[key] = value
        return value
      },
      set(value) {
        Object.defineProperty(this, key, { configurable: true, enumerable: true, writable: true, value })
      },
    })
  }
}

export class StatFs {
  constructor(values, bigint) {
    for (const [name, value] of Object.entries(values)) this[name] = bigint ? BigInt(value) : Number(value)
  }
}

export function fileMode(value) {
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value)) throw Object.assign(new TypeError('Invalid octal mode'), { code: 'ERR_INVALID_ARG_VALUE' })
    value = Number.parseInt(value, 8)
  }
  if (typeof value !== 'number') throw Object.assign(new TypeError('Invalid mode'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw Object.assign(new RangeError('Mode out of range'), { code: 'ERR_OUT_OF_RANGE' })
  }
  return value
}

// 只影响当前会话后续创建的文件，不调用进程全局的 umask。
let mask = 0o022
export function umask(value) {
  const previous = mask
  if (value !== undefined) mask = fileMode(value)
  return previous
}

export function creationMode(mode = 0o666) {
  return fileMode(mode) & 0o777 & ~mask
}

export function ownership(uid, gid) {
  for (const id of [uid, gid]) {
    if (typeof id !== 'number') throw Object.assign(new TypeError('Invalid owner'), { code: 'ERR_INVALID_ARG_TYPE' })
    if (!Number.isInteger(id) || id < -1 || id > 0xffffffff) {
      throw Object.assign(new RangeError('Owner out of range'), { code: 'ERR_OUT_OF_RANGE' })
    }
  }
  return [uid, gid]
}

export function timestamp(time) {
  if (time instanceof Date && Number.isFinite(time.getTime())) return time.getTime()
  if (typeof time === 'string' && Number.isFinite(Number(time))) return Math.trunc(Number(time) * 1000)
  if (Number.isFinite(time)) return time < 0 ? Date.now() : Math.trunc(time * 1000)
  throw Object.assign(new TypeError('Invalid time'), { code: 'ERR_INVALID_ARG_TYPE' })
}
