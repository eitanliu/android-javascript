// 与原有顶层和构造器快照分开统计。仅查看函数自有字段及明确列出的公开命名空间。
module.exports = function supplement(load, modules) {
  const functions = Object.create(null)
  const namespaces = Object.create(null)
  const ignored = new Set(['name', 'length', 'prototype', 'arguments', 'caller', 'constructor'])
  function fields(value, prefix, output, fn = false) {
    if (!value) return
    for (const key of Object.getOwnPropertyNames(value).sort()) {
      if (key.startsWith('_') || key === 'constructor' || (fn && ignored.has(key))) continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      output[prefix + '.' + key] ??= descriptor.get ? 'getter' : typeof descriptor.value
    }
  }
  for (const module of modules) {
    const api = load('node:' + module)
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(api))) {
      if (/^[_A-Z]/.test(key) || typeof descriptor.value !== 'function') continue
      fields(descriptor.value, module + '.' + key, functions, true)
    }
  }
  const paths = [
    'buffer.constants', 'crypto.constants', 'crypto.webcrypto', 'crypto.subtle', 'fs.constants',
    'http.globalAgent', 'https.globalAgent', 'os.constants', 'os.constants.signals', 'os.constants.errno',
    'os.constants.priority', 'os.constants.dlopen', 'process.features', 'process.release',
    'process.report', 'process.finalization', 'timers.promises', 'zlib.constants', 'zlib.codes',
  ]
  for (const path of paths) {
    const [module, ...keys] = path.split('.')
    const root = keys.reduce((value, key) => value?.[key], load('node:' + module))
    fields(root, path, namespaces)
    // WebCrypto 的公共方法来自原型。Agent 的原型已经由主快照统计。
    if (path === 'crypto.subtle' || path === 'crypto.webcrypto') {
      for (let value = root && Object.getPrototypeOf(root); value && value !== Object.prototype; value = Object.getPrototypeOf(value)) {
        fields(value, path, namespaces)
      }
    }
  }
  return { functions, namespaces }
}
