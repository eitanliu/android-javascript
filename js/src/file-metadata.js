import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'
import { inspect } from 'node-inspect-extracted'

const fieldNames = ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks']
const times = ['atime', 'mtime', 'ctime', 'birthtime']
const kinds = {
  isDirectory: 0o040000, isFile: 0o100000, isBlockDevice: 0o060000, isCharacterDevice: 0o020000,
  isSymbolicLink: 0o120000, isFIFO: 0o010000, isSocket: 0o140000,
}

// Stats 的类型取决于实时 mode，不能复用 Dirent 在枚举目录时捕获的类型。
class StatsBase {}
for (const [name, mask] of Object.entries(kinds)) {
  StatsBase.prototype[name] = {
    [name]() {
      return (Number(this.mode) & 0o170000) === mask
    },
  }[name]
}

let warned = false
export class Stats extends StatsBase {
  constructor(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs) {
    super()
    if (!warned) {
      warned = true
      process.emitWarning('fs.Stats constructor is deprecated.', 'DeprecationWarning', 'DEP0180')
    }
    Object.assign(this, { dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs })
  }
}

class BigIntStats extends StatsBase {}
constructorNames({ Stats, BigIntStats })
statDates(Stats)
statDates(BigIntStats)

export function fileStats(data, options) {
  const bigint = options?.bigint
  const stat = Object.create(bigint ? BigIntStats.prototype : Stats.prototype)
  for (const key of fieldNames) {
    if (data[key] !== undefined) stat[key] = bigint ? BigInt(data[key]) : Number(data[key])
  }
  const nanos = {}
  for (const key of times) {
    const seconds = data[key + 'Sec']
    const fraction = data[key + 'Nsec']
    const millis = data[key + 'Ms']
    if (bigint) {
      const ns = seconds == null ? BigInt(millis ?? 0) * 1000000n : BigInt(seconds) * 1000000000n + BigInt(fraction)
      stat[key + 'Ms'] = ns / 1000000n
      nanos[key + 'Ns'] = ns
    } else {
      stat[key + 'Ms'] = seconds == null ? millis : seconds * 1000 + fraction / 1e6
    }
  }
  return bigint ? Object.assign(stat, nanos) : stat
}

// 按 Node 公开顺序保留卷内的数值和纳秒，首次访问日期时再由对应的毫秒数计算。
export function volumeStats(data, bigint) {
  const stat = Object.create(bigint ? BigIntStats.prototype : Stats.prototype)
  for (const name of fieldNames) stat[name] = data[name]
  for (const key of times) stat[key + 'Ms'] = data[key + 'Ms']
  if (bigint) {
    for (const key of times) stat[key + 'Ns'] = data[key + 'Ns']
  }
  return stat
}

// 日期在首次访问时缓存到实例，后续赋值只影响该份统计结果。
export function statDates(Stats) {
  for (const key of times) {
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
constructorNames({ StatFs })

export function fileInteger(name, value, min, max) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isInteger(value) || value < min || value > max) {
    const expected = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    const message = 'The value of "' + name + '" is out of range. It must be ' + expected + '. Received ' + value
    throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
  }
  return value
}

export function fileMode(value, name = 'mode') {
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value)) {
      const key = name.includes('.') ? 'property' : 'argument'
      const message = "The " + key + " '" + name + "' must be a 32-bit unsigned integer or an octal string. Received " + inspect(value)
      throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    value = Number.parseInt(value, 8)
  }
  return fileInteger(name, value ?? undefined, 0, 0xffffffff) + 0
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
  fileInteger('uid', uid, -1, 0xffffffff)
  fileInteger('gid', gid, -1, 0xffffffff)
  return [uid, gid]
}

// 与 Node 的秒数转换一致，先截取整数秒，再单独换算小数部分，避免合并为纳秒时丢失精度。
export function splitSeconds(value) {
  const seconds = Math.trunc(value)
  const nanos = Math.trunc((value - seconds) * 1e9)
  return nanos < 0 ? [seconds - 1, nanos + 1e9] : [seconds, nanos]
}

export function timestamp(time) {
  if (time instanceof Date) return splitSeconds(time.getTime() / 1000 || 0)
  if (typeof time === 'string' && Number.isFinite(Number(time))) return splitSeconds(Number(time))
  if (Number.isFinite(time)) return splitSeconds(time < 0 ? Date.now() / 1000 : time)
  throw Object.assign(new TypeError('Invalid time'), { code: 'ERR_INVALID_ARG_TYPE' })
}
