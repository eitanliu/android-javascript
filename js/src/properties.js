// 多结果回调的字段名由运行库内部共享，不占用应用可覆盖的 util.promisify.custom。
export const customPromisifyArgs = Symbol('customPromisifyArgs')

// 打包可缩短局部变量名，跨模块公开的构造器仍使用标准名称。
export function constructorNames(types, web = false) {
  for (const [name, type] of Object.entries(types)) {
    if (typeof type !== 'function' || !type.prototype) continue
    if (type.name !== name && Object.getOwnPropertyDescriptor(type, 'name')?.configurable) {
      Object.defineProperty(type, 'name', { value: name })
    }
    if (web && !Object.hasOwn(type.prototype, Symbol.toStringTag)) {
      Object.defineProperty(type.prototype, Symbol.toStringTag, { value: name, configurable: true })
    }
  }
}

// Node 的模块属性并非都能重新赋值。对可替换的流构造器和 Agent 保留单独的写入入口。
export function accessors(target, names, { writable = false, enumerable = true, configurable = true } = {}) {
  for (const name of names) {
    const property = Object.getOwnPropertyDescriptor(target, name)
    if (!property?.configurable || property.get) continue
    let value = property.value
    Object.defineProperty(target, name, {
      enumerable, configurable, get: () => value,
      set: writable ? next => { value = next } : undefined,
    })
  }
}

export function lazy(target, key, create, writable = false) {
  function set(value) {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable })
  }
  Object.defineProperty(target, key, {
    enumerable: true, configurable: true,
    get() {
      const value = create()
      if (writable) set(value)
      else Object.defineProperty(target, key, { enumerable: true, configurable: true, get: () => value })
      return value
    },
    set: writable ? set : undefined,
  })
}
