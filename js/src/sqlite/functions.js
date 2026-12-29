import { integer, invalid, options } from './values'
import { callbackFailure, check } from './engine'

function argumentsOf(sqlite, count, array, big) {
  const { capi: c, wasm } = sqlite
  return Array.from({ length: count }, (_, i) => {
    const value = wasm.peekPtr(array + wasm.ptr.size * i)
    if (c.sqlite3_value_type(value) === c.SQLITE_INTEGER) return integer(c.sqlite3_value_int64(value), big)
    return c.sqlite3_value_to_js(value)
  })
}

function result(c, context, value) {
  if (value == null) c.sqlite3_result_null(context)
  else if (typeof value === 'number') c.sqlite3_result_double(context, value)
  else if (typeof value === 'bigint') {
    if (BigInt.asIntN(64, value) === value) c.sqlite3_result_int64(context, value)
    else c.sqlite3_result_error(context, 'BigInt value is too large for SQLite', -1)
  } else if (typeof value === 'string') c.sqlite3_result_js(context, value)
  else if (ArrayBuffer.isView(value)) c.sqlite3_result_js(context, new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  else c.sqlite3_result_error(context, 'Returned JavaScript value cannot be converted to a SQLite value', -1)
}

// 直接读取 SQLite 值的类型，保留整数和 REAL 的区别。所有指针在注销函数或关闭连接后释放。
export function defineFunction(connection, name, config, fn, aggregate = false) {
  if (typeof name !== 'string') invalid('name', 'a string')
  if (typeof config === 'function' && !aggregate) {
    fn = config
    config = {}
  }
  const flags = options(config, { deterministic: false, directOnly: false, varargs: false, useBigIntArguments: false })
  if (aggregate) {
    if (config?.start === undefined) invalid('options.start', 'a function or a primitive value')
    if (typeof config.step !== 'function') invalid('options.step', 'a function')
    for (const key of ['inverse', 'result']) {
      if (config[key] !== undefined && typeof config[key] !== 'function') invalid('options.' + key, 'a function')
    }
  } else if (typeof fn !== 'function') invalid('function', 'a function')
  const { sqlite, db, functions } = connection
  const { capi: c, wasm } = sqlite
  const arity = flags.varargs ? -1 : aggregate ? Math.max(0, config.step.length - 1) : fn.length
  const encoding = c.SQLITE_UTF8 | (flags.deterministic ? c.SQLITE_DETERMINISTIC : 0) |
    (flags.directOnly ? c.SQLITE_DIRECTONLY : 0)
  const pointers = []
  function install(handler, signature = 'v(pip)') {
    const ptr = wasm.installFunction((ctx, count, args) => {
      try {
        handler(ctx, argumentsOf(sqlite, count ?? 0, args, flags.useBigIntArguments))
      } catch (error) {
        callbackFailure(sqlite, error)
        c.sqlite3_result_error(ctx, 'JavaScript callback failed', -1)
      }
    }, signature)
    pointers.push(ptr)
    return ptr
  }
  function dispose() {
    for (const pointer of pointers) wasm.uninstallFunction(pointer)
  }
  try {
    let rc
    if (!aggregate) {
      const call = install((ctx, args) => result(c, ctx, fn(...args)))
      rc = c.sqlite3_create_function_v2(db, name, arity, encoding, 0, call, 0, 0, 0)
    } else {
      const groups = new Map()
      const current = key => {
        if (!groups.has(key)) groups.set(key, typeof config.start === 'function' ? config.start() : config.start)
        return groups.get(key)
      }
      const update = callback => install((ctx, args) => {
        const key = c.sqlite3_aggregate_context(ctx, 1)
        groups.set(key, callback(current(key), ...args))
      })
      const read = final => install(ctx => {
        const key = c.sqlite3_aggregate_context(ctx, 1)
        const value = current(key)
        if (final) groups.delete(key)
        result(c, ctx, config.result ? config.result(value) : value)
      }, 'v(p)')
      const step = update(config.step)
      const final = read(true)
      rc = config.inverse
        ? c.sqlite3_create_window_function(db, name, arity, encoding, 0, step, final, read(false), update(config.inverse), 0)
        : c.sqlite3_create_function_v2(db, name, arity, encoding, 0, 0, step, final, 0)
    }
    check(sqlite, db, rc)
  } catch (error) {
    dispose()
    throw error
  }
  const key = name.toLowerCase() + '/' + arity
  functions.get(key)?.()
  functions.set(key, dispose)
}

export function setAuthorizer(connection, callback) {
  if (callback !== null && typeof callback !== 'function') invalid('callback', 'a function or null')
  const { sqlite, db } = connection
  const c = sqlite.capi
  function authorize(_, action, a, b, database, source) {
    try {
      const decision = callback === null ? c.SQLITE_OK : callback(action, a || null, b || null, database || null, source || null)
      if (!Number.isInteger(decision)) throw new TypeError('Authorizer callback must return an integer authorization code')
      // 由 SQLite 解析并授权后识别只读 PRAGMA，兼容引号、注释、数据库前缀和多语句。
      if (connection.encodingModule && connection.preparing && action === c.SQLITE_PRAGMA &&
          a?.toLowerCase() === 'encoding' && b === 0) {
        connection.preparing.encoding = decision === c.SQLITE_OK
      }
      return decision
    } catch (error) {
      callbackFailure(sqlite, error)
      return c.SQLITE_DENY
    }
  }
  const handler = callback === null && !connection.encodingModule ? 0 : authorize
  check(sqlite, db, c.sqlite3_set_authorizer(db, handler, 0))
  connection.authorize = handler
}
