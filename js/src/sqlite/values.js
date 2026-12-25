import { pathModules } from '../paths'

export function invalid(name, expected) {
  throw Object.assign(new TypeError('The "' + name + '" argument must be ' + expected + '.'), {
    code: 'ERR_INVALID_ARG_TYPE',
  })
}

export function state(message) {
  throw Object.assign(new Error(message), { code: 'ERR_INVALID_STATE' })
}

export function illegal() {
  throw Object.assign(new Error('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' })
}

export function outOfRange(message) {
  throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' })
}

export function invalidValue(message) {
  throw Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' })
}

export function fileName(file) {
  if (file instanceof URL) file = pathModules.url.fileURLToPath(file)
  if (file instanceof Uint8Array) file = Buffer.from(file).toString()
  if (typeof file !== 'string' || file.includes('\0')) invalid('path', 'a string, Uint8Array, or URL without null bytes')
  return file
}

export function flag(value, name) {
  if (typeof value !== 'boolean') invalid(name, 'a boolean')
  return value
}

export function options(value = {}, defaults = {}) {
  if (!value || typeof value !== 'object') invalid('options', 'an object')
  const result = { ...defaults }
  for (const key of Object.keys(defaults)) {
    if (value[key] !== undefined) result[key] = flag(value[key], 'options.' + key)
  }
  return result
}

export const statementFlags = {
  readBigInts: false, returnArrays: false,
  allowBareNamedParameters: true, allowUnknownNamedParameters: false,
}
export const databaseFlags = {
  ...statementFlags, open: true, readOnly: false, enableForeignKeyConstraints: true,
  enableDoubleQuotedStringLiterals: false, allowExtension: false, defensive: true,
}

export function connectionOptions(input = {}) {
  const result = options(input, databaseFlags)
  result.timeout = input.timeout === undefined ? 0 : input.timeout
  if (!Number.isInteger(result.timeout)) invalid('options.timeout', 'an integer')
  if (input.limits !== undefined && (!input.limits || typeof input.limits !== 'object')) invalid('options.limits', 'an object')
  result.limits = { ...input.limits }
  return result
}

export function integer(value, big) {
  if (big) return BigInt(value)
  if (!Number.isSafeInteger(Number(value))) outOfRange('Value is too large to be represented as a JavaScript number: ' + value)
  return Number(value)
}

export function int64(value) {
  if (BigInt.asIntN(64, value) !== value) invalidValue('BigInt value is too large to bind.')
  return value
}

// sqlite3_bind_parameter_name 的索引从 1 开始。位置参数跳过已经命名的槽，未绑定的值保持 NULL。
export function bindings(names, args, flags, assign) {
  const first = args[0]
  let start = 0
  if (first !== null && typeof first === 'object' && !ArrayBuffer.isView(first)) {
    start = 1
    const bare = new Map()
    if (flags.allowBareNamedParameters) {
      for (const name of names) {
        if (name == null) continue
        const key = name.slice(1)
        const other = bare.get(key)
        if (other && other !== name) {
          state("Cannot create bare named parameter '" + key + "' because of conflicting names '" + other + "' and '" + name + "'.")
        }
        bare.set(key, name)
      }
    }
    for (const key of Object.keys(first)) {
      const index = names.indexOf(bare.get(key) ?? key)
      if (index >= 0) assign(index + 1, first[key])
      else if (!flags.allowUnknownNamedParameters) state("Unknown named parameter '" + key + "'")
    }
  }
  let index = 0
  for (let i = start; i < args.length; i++) {
    while (index < names.length && names[index] != null && !names[index].startsWith('?')) index++
    assign(++index, args[i])
  }
}

// 每个数据库独立持有缓存。命中后移动到末尾，淘汰时释放对应的预编译语句。
export class SQLTagStore {
  #entries = new Map()

  constructor(db, capacity) {
    if (!Number.isInteger(capacity) || capacity <= 0) outOfRange('The "maxSize" argument must be a positive integer.')
    Object.defineProperties(this, {
      db: { get: () => db, enumerable: true },
      capacity: { get: () => capacity, enumerable: true },
      size: { get: () => this.#entries.size, enumerable: true },
    })
  }
  #prepare(strings) {
    if (!Array.isArray(strings) || !strings.every(s => typeof s === 'string')) {
      throw Object.assign(new TypeError('First argument must be an array of strings (template literal).'), {
        code: 'ERR_INVALID_ARG_TYPE',
      })
    }
    const query = strings.join('?')
    let statement = this.#entries.get(query)
    if (statement) this.#entries.delete(query)
    else {
      statement = this.db.prepare(query)
      if (this.#entries.size >= this.capacity) {
        const oldest = this.#entries.keys().next().value
        this.#entries.get(oldest)[Symbol.dispose]()
        this.#entries.delete(oldest)
      }
    }
    this.#entries.set(query, statement)
    return statement
  }
  get(strings, ...args) { return this.#prepare(strings).get(...args) }
  all(strings, ...args) { return this.#prepare(strings).all(...args) }
  iterate(strings, ...args) { return this.#prepare(strings).iterate(...args) }
  run(strings, ...args) { return this.#prepare(strings).run(...args) }
  clear() {
    for (const value of this.#entries.values()) value[Symbol.dispose]()
    this.#entries.clear()
  }
}
