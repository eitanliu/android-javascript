// 只读取接口名与类型，不调用任意 getter，不采集进程环境、文件内容或网络信息。
module.exports = function snapshot(load) {
  const names = [
    'assert', 'buffer', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel',
    'dns', 'events', 'fs', 'http', 'https', 'net', 'os', 'path', 'perf_hooks', 'process',
    'querystring', 'stream', 'stream/consumers', 'stream/promises', 'string_decoder',
    'timers', 'timers/promises', 'tls', 'trace_events', 'url', 'util', 'zlib',
  ]
  const intrinsic = new Set(['prototype', 'arguments', 'caller', 'name', 'length'])
  function describe(object, types, prefix = '') {
    const keys = Object.getOwnPropertyNames(object).sort()
    for (const key of keys) {
      if (key.startsWith('_') || key === 'constructor' || (typeof object === 'function' && intrinsic.has(key))) continue
      const descriptor = Object.getOwnPropertyDescriptor(object, key)
      const value = descriptor.value
      types[prefix + key] = descriptor.get ? 'getter' : typeof value
      if (prefix || typeof value !== 'function' || !/^[A-Z]/.test(key)) continue
      describe(value, types, key + '.')
      if (value.prototype) describe(value.prototype, types, key + '.prototype.')
    }
  }
  const result = {}
  for (const name of names) {
    const api = load('node:' + name)
    const types = Object.create(null)
    describe(api, types)
    if (name === 'fs' || name === 'dns' || name === 'stream') describe(load(name + '/promises'), types, 'promises.')
    if (name === 'util') describe(api.types, types, 'types.')
    if (name === 'perf_hooks') {
      describe(api.performance, types, 'performance.')
      let parent = Object.getPrototypeOf(api.performance)
      while (parent && parent !== Object.prototype) {
        describe(parent, types, 'performance.')
        parent = Object.getPrototypeOf(parent)
      }
    }
    result[name] = types
  }
  return result
}
