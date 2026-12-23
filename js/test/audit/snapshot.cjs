// 记录接口、描述符和公共数值常量，仅访问已列明的构造器及命名空间，不采集环境变量或网络信息。
module.exports = function snapshot(load) {
  const names = [
    'assert', 'buffer', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel',
    'dns', 'events', 'fs', 'http', 'https', 'net', 'os', 'path', 'perf_hooks', 'process',
    'querystring', 'stream', 'stream/consumers', 'stream/promises', 'string_decoder',
    'timers', 'timers/promises', 'tls', 'trace_events', 'url', 'util', 'zlib',
  ]
  const intrinsic = new Set(['prototype', 'arguments', 'caller', 'name', 'length'])
  const constructors = new Set([
    'SocketAddress', 'BlockList', 'WebSocket', 'CloseEvent', 'MessageEvent', 'ReadStream', 'WriteStream',
    'FileReadStream', 'FileWriteStream', 'EventEmitterAsyncResource',
  ])
  function ancestry(object, types, prefix) {
    for (let value = object; value && value !== Object.prototype && value !== Function.prototype; value = Object.getPrototypeOf(value)) {
      describe(value, types, prefix)
    }
  }
  function describe(object, types, prefix = '') {
    const keys = Object.getOwnPropertyNames(object).sort()
    for (const key of keys) {
      if (key.startsWith('_') || key === 'constructor' || (typeof object === 'function' && intrinsic.has(key))) continue
      const descriptor = Object.getOwnPropertyDescriptor(object, key)
      if (Object.hasOwn(types, prefix + key)) continue
      const value = !prefix && descriptor.get && constructors.has(key) ? object[key] : descriptor.value
      types[prefix + key] = descriptor.get ? 'getter' : typeof value
      if (prefix || typeof value !== 'function' || !/^[A-Z]/.test(key)) continue
      ancestry(value, types, key + '.')
      if (value.prototype) ancestry(value.prototype, types, key + '.prototype.')
    }
  }
  const result = {}
  for (const name of names) {
    const api = load('node:' + name)
    const types = Object.create(null)
    describe(api, types)
    if (['buffer', 'constants', 'crypto', 'dns', 'http', 'tls', 'zlib'].includes(name)) {
      for (const key of Object.keys(types)) {
        if (!key.includes('.') && types[key] === 'number') types[key] = 'number:' + api[key]
      }
    }
    if (name === 'fs' || name === 'dns' || name === 'stream') describe(load(name + '/promises'), types, 'promises.')
    if (name === 'util') describe(api.types, types, 'types.')
    if (name === 'string_decoder') describe(new api.StringDecoder('utf8'), types, 'StringDecoder.prototype.')
    if (name === 'util') {
      describe(new api.TextEncoder(), types, 'TextEncoder.prototype.')
      describe(new api.TextDecoder(), types, 'TextDecoder.prototype.')
    }
    if (name === 'perf_hooks') ancestry(api.performance, types, 'performance.')
    result[name] = types
  }
  return result
}
