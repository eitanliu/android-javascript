import { integer, int64, invalid, options, state } from './values'

function argument(encoded, big) {
  const bytes = Buffer.from(encoded, 'base64')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  switch (bytes[0]) {
    case 1: return integer(view.getBigInt64(1, true), big)
    case 2: return view.getFloat64(1, true)
    case 3: return bytes.toString('utf8', 1)
    case 4: return Uint8Array.from(bytes.subarray(1))
    default: return null
  }
}

function encode(value) {
  if (value == null) return Buffer.from([5])
  if (typeof value === 'bigint' || typeof value === 'number') {
    const bytes = Buffer.alloc(9)
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (typeof value === 'bigint') {
      bytes[0] = 1
      data.setBigInt64(1, int64(value), true)
    } else {
      bytes[0] = 2
      data.setFloat64(1, value, true)
    }
    return bytes
  }
  if (typeof value === 'string') return Buffer.concat([Buffer.from([3]), Buffer.from(value)])
  if (ArrayBuffer.isView(value)) return Buffer.concat([Buffer.from([4]), Buffer.from(value.buffer, value.byteOffset, value.byteLength)])
  return Buffer.from([0])
}

// 回调在同一 isolate 运行，宿主按请求编号等待其结果。发生异常时先解开原生调用栈再向调用方重抛。
export function callbacks(request) {
  let next = 0
  let active = false
  const handlers = new Map()
  const errors = new Map()
  function receive(message) {
    let response = null
    active = true
    try {
      const entry = handlers.get(message.handler)
      const inputs = message.args.map(arg => argument(arg, entry.big))
      response = encode(entry.call(message.phase, message.group, inputs)).toString('base64')
    } catch (error) {
      if (!errors.has(message.request)) errors.set(message.request, error)
    } finally {
      active = false
      request('sqliteAnswer', [message.sqliteCallback, response]).promise.catch(error => process.emitWarning(error))
    }
  }
  async function send(payload) {
    if (active) state('Reentrant SQLite calls are not supported')
    const operation = request('sqlite', payload, undefined, receive)
    try {
      const response = await operation.promise
      if (errors.has(operation.id)) throw errors.get(operation.id)
      return response
    } finally {
      errors.delete(operation.id)
    }
  }
  function add(call, big = false) {
    const id = ++next
    handlers.set(id, { call, big })
    return id
  }
  function remove(id) { handlers.delete(id) }
  async function register(connection, name, kind, arity, flags, callback, big) {
    const id = callback ? add(callback, big) : 0
    const key = kind === 3 ? 'authorizer' : name.toLowerCase() + '/' + arity
    try {
      await connection.send('define', id, name, arity, flags, kind)
    } catch (error) {
      remove(id)
      throw error
    }
    remove(connection.references.get(key))
    connection.references.set(key, id)
  }
  function define(connection, name, config, fn, aggregate) {
    if (typeof name !== 'string') invalid('name', 'a string')
    if (!aggregate && typeof config === 'function') {
      fn = config
      config = {}
    }
    const opts = options(config, { useBigIntArguments: false, varargs: false, deterministic: false, directOnly: false })
    const flags = (opts.deterministic ? 2048 : 0) | (opts.directOnly ? 524288 : 0)
    if (!aggregate) {
      if (typeof fn !== 'function') invalid('function', 'a function')
      return register(connection, name, 0, opts.varargs ? -1 : fn.length, flags, (_, group, args) => fn(...args), opts.useBigIntArguments)
    }
    if (config?.start === undefined) invalid('options.start', 'a function or a primitive value')
    if (typeof config.step !== 'function') invalid('options.step', 'a function')
    for (const key of ['inverse', 'result']) {
      if (config[key] !== undefined && typeof config[key] !== 'function') invalid('options.' + key, 'a function')
    }
    const groups = new Map()
    const arity = opts.varargs ? -1 : Math.max(0, config.step.length - 1)
    return register(connection, name, config.inverse ? 2 : 1, arity, flags, (phase, group, args) => {
      if (!groups.has(group)) groups.set(group, typeof config.start === 'function' ? config.start() : config.start)
      const value = groups.get(group)
      if (phase === 1 || phase === 4) {
        const update = phase === 1 ? config.step : config.inverse
        groups.set(group, update(value, ...args))
        return
      }
      if (phase === 2) groups.delete(group)
      return config.result ? config.result(value) : value
    }, opts.useBigIntArguments)
  }
  function authorize(connection, handler) {
    if (handler !== null && typeof handler !== 'function') invalid('callback', 'a function or null')
    const check = (_, group, args) => {
      const code = handler(...args)
      if (!Number.isInteger(code)) throw new TypeError('Authorizer callback must return an integer authorization code')
      return BigInt(code)
    }
    return register(connection, '', 3, 0, 0, handler && check)
  }
  async function apply(connection, bytes, config = {}) {
    if (!(bytes instanceof Uint8Array)) invalid('changeset', 'a Uint8Array')
    options(config)
    for (const key of ['filter', 'onConflict']) {
      if (config[key] !== undefined && typeof config[key] !== 'function') invalid('options.' + key, 'a function')
    }
    const id = add((phase, group, [value]) => {
      if (phase === 6) return config.filter(value) ? 1n : 0n
      if (!config.onConflict) return BigInt(NODE_SQLITE_CONSTANTS.SQLITE_CHANGESET_ABORT)
      const choice = config.onConflict(value)
      return Number.isInteger(choice) ? BigInt(choice) : -1n
    })
    try {
      return await connection.send('apply', Buffer.from(bytes).toString('base64'), id, !!config.filter)
    } finally {
      remove(id)
    }
  }
  return { send, define, authorize, apply, remove }
}
