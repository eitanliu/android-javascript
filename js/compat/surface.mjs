import { readFile } from 'node:fs/promises'

// 固定路径与核验方式，来源见 surface.json。清单没有参考值，每轮都在两端独立执行同一份操作。
const checks = new Set(['signature', 'prototype', 'descriptor', 'namespace', 'constant', 'entry'])
const bindings = new Set([
  'node:fs.ReadStream', 'node:fs.FileReadStream', 'node:fs.promises', 'node:timers.promises',
  'node:http.CloseEvent', 'node:http.MessageEvent', 'node:http.WebSocket',
])

function pathParts(path) {
  const start = path.indexOf('[')
  const parts = (start < 0 ? path : path.slice(0, start)).split('.')
  if (parts.some(key => !/^[a-zA-Z$][\w$]*$/.test(key) || ['env', 'constructor'].includes(key))) {
    throw Error('无效结构核验路径 ' + path)
  }
  if (start >= 0) {
    const token = path.slice(start)
    const symbol = /^\[Symbol\.(dispose|toStringTag|species)\]$/.exec(token)
    const shared = /^\[Symbol\.for\("([\w.]+)"\)\]$/.exec(token)
    if (symbol) parts.push({ symbol: symbol[1] })
    else if (shared) parts.push({ shared: shared[1] })
    else throw Error('不支持的符号路径 ' + path)
  }
  return parts
}

// 此函数的源码在测试端运行，不能依赖控制端上下文。只加载已登记模块，不执行被观察的业务函数。
async function exercise(moduleId, paths) {
  const api = require(moduleId)
  const needsBindings = paths.some(item => item.binding || item.checks.includes('namespace'))
  const namespace = needsBindings ? await import(moduleId) : undefined
  const token = Symbol('replacement')
  const own = Object.getOwnPropertyDescriptor
  function find(object, key) {
    let depth = 0
    for (let current = object; current != null; current = Object.getPrototypeOf(current)) {
      const property = own(current, key)
      if (property) return { property, owner: current, depth }
      depth++
    }
  }

  // 逐次预绑定实参，观察剩余参数个数下降至零的过程。函数体始终不执行。
  function signature(fn) {
    if (typeof fn !== 'function') return null
    const length = own(fn, 'length')?.value
    if (!Number.isSafeInteger(length) || length < 0 || !Object.hasOwn(own(fn, 'name') ?? {}, 'value')) return null
    const lengths = []
    let bound = Reflect.apply(Function.prototype.bind, fn, [undefined])
    do {
      lengths.push(bound.length)
      bound = Reflect.apply(Function.prototype.bind, bound, [undefined, token])
    } while (lengths.at(-1) > 0)
    lengths.push(bound.length)
    return lengths
  }

  // 数据属性的可写性通过子对象接收者检验。访问器仅遮蔽与删除，不读取，也不触发 setter。
  function inheritance(object, key, found) {
    const child = Object.create(object)
    const inherited = find(child, key)
    const data = Object.hasOwn(found.property, 'value')
    const identity = data ? Object.is(Reflect.get(child, key), found.property.value)
      : inherited.property.get === found.property.get && inherited.property.set === found.property.set
    const written = data ? Reflect.set(child, key, token) : null
    const shadowed = Reflect.defineProperty(child, key, { value: token, configurable: true }) && own(child, key)?.value === token
    const restored = Reflect.deleteProperty(child, key) && !Object.hasOwn(child, key) && find(child, key)?.owner === found.owner
    if (!identity || !shadowed || !restored) throw Error('Prototype shadow or restore failed')
    return { hops: inherited.depth, identity, written, shadowed, restored }
  }

  // 改写和删除只发生在独立副本，避免触碰进程入口、系统常量或共享原型。
  function descriptor(key, property) {
    const copy = Object.create(null)
    Object.defineProperty(copy, key, property)
    const data = Object.hasOwn(property, 'value')
    const enumerable = data ? Object.hasOwn(Object.assign(Object.create(null), copy), key)
      : Object.prototype.propertyIsEnumerable.call(copy, key)
    const writable = data ? Reflect.set(copy, key, token) && own(copy, key)?.value === token : null
    const redefined = Reflect.defineProperty(copy, key, { enumerable: !enumerable })
    const deleted = Reflect.deleteProperty(copy, key)
    return { data, enumerable, writable, redefined, deleted }
  }

  function check({ parts, checks, binding }) {
    let object = api
    for (let i = 0; i + 1 < parts.length; i++) {
      const key = parts[i]
      const parent = find(object, key)?.property
      if (!parent) return { missing: 'parent' }
      if (Object.hasOwn(parent, 'value')) object = parent.value
      else if (i === 0 && binding && Object.hasOwn(namespace, key)) {
        // 只取已核对的 ESM 公开绑定，绝不调用 CommonJS 上的惰性 getter。
        object = namespace[key]
      } else return { unavailable: 'accessor' }
    }
    const last = parts.at(-1)
    const key = typeof last === 'string' ? last : last.shared ? Symbol.for(last.shared) : Symbol[last.symbol]
    const found = find(object, key)
    if (!found) return { missing: 'member' }
    const value = found.property.value
    const result = {}
    for (const name of checks) {
      if (name === 'signature') {
        result.signature = signature(value)
        if (!result.signature && typeof value === 'function') return { unavailable: 'function metadata' }
      }
      if (name === 'prototype') result.prototype = inheritance(object, key, found)
      if (name === 'descriptor' || name === 'constant' || name === 'entry') result.descriptor = descriptor(key, found.property)
      if (name === 'namespace') {
        // 在派生对象上遮蔽具名绑定并移除，确认可见性是否恢复，不读取绑定内容。
        const child = Object.create(namespace)
        Object.defineProperty(child, key, { configurable: true, value: token })
        result.namespace = Reflect.deleteProperty(child, key) && Reflect.has(child, key)
      }
      if (name === 'constant') result.constant = Number.isFinite(value) ? value : null
      if (name === 'entry') result.entry = typeof value
    }
    return result
  }
  return Object.fromEntries(paths.map(item => {
    try {
      return [item.id, check(item)]
    } catch (error) {
      return [item.id, { error: error?.code ?? error?.name ?? 'Error' }]
    }
  }))
}

export async function surfaceCases() {
  const inventory = JSON.parse(await readFile(new URL('./surface.json', import.meta.url), 'utf8'))
  const seen = new Set()
  return Object.entries(inventory.modules).map(([module, groups]) => {
    const paths = []
    const verificationTypes = {}
    for (const [group, suffixes] of Object.entries(groups)) {
      const methods = group.split('+')
      if (methods.some(name => !checks.has(name))) throw Error('未知结构核验类型 ' + group)
      for (const suffix of suffixes) {
        const id = module + '.' + suffix
        if (seen.has(id)) throw Error('重复的结构核验路径 ' + id)
        seen.add(id)
        const parts = pathParts(suffix)
        paths.push({ id, parts, checks: methods, binding: bindings.has(module + '.' + parts[0]) })
        verificationTypes[id] = methods.includes('prototype') ? 'prototype' : methods.includes('signature') ? 'signature' : 'descriptor'
      }
    }
    const apis = paths.map(item => item.id)
    return {
      id: 'structure/' + module, filename: 'structure/' + module.slice(5) + '.mjs',
      category: 'structure', modules: [module], apis, verifiedApis: apis, verificationTypes,
      surfaceChecks: Object.fromEntries(paths.map(item => [item.id, item.checks])),
      source: 'return await (' + exercise.toString() + ')(...' + JSON.stringify([module, paths]) + ')',
    }
  })
}
