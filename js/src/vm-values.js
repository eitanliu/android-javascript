// Node 的主环境和独立上下文都不公开 Chromium 遗留的断词扩展。标准 Intl.Segmenter 仍由系统提供。
export function prepareRealm(root) {
  if (root.Intl) Reflect.deleteProperty(root.Intl, 'v8BreakIterator')
}

// 函数源码也在独立 isolate 中执行。只依赖 ECMAScript 内建对象，不捕获会话端口或宿主模块。
export function contextValues(root, remote, ports, slots, compileBody) {
  const { defineProperty, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, getOwnPropertyNames, getOwnPropertySymbols } = Object
  const { stringify } = JSON
  const original = new Set(remote ? getOwnPropertyNames(root) : [])
  const array = Array.isArray
  const plain = Object.prototype
  const { is } = Object
  const { deleteProperty, apply } = Reflect
  const stackGetter = getOwnPropertyDescriptor(new Error(), 'stack')?.get
  const types = { Object, Array, Date, Map, Set, RegExp, BigInt, TypeError, Error, Promise, Function }
  // 使用内建的拆箱操作，避免调用脚本自定义的 valueOf 或把包装对象压成原始值。
  const unbox = new Map([String, Number, Boolean, BigInt].map(Type => [Type.prototype, Type.prototype.valueOf]))
  const errors = [Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError, AggregateError]
  const views = [DataView, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array]
  if (typeof Float16Array !== 'undefined') views.push(Float16Array)
  const Storage = ArrayBuffer
  const Bytes = Uint8Array
  const typed = getPrototypeOf(Bytes.prototype)
  const viewType = getOwnPropertyDescriptor(typed, Symbol.toStringTag).get
  const getters = [DataView.prototype, typed].map(prototype =>
    ['buffer', 'byteOffset', prototype === typed ? 'length' : 'byteLength'].map(key =>
      getOwnPropertyDescriptor(prototype, key).get))
  // 引用编号不应让已经离开上下文的每次临时返回值常驻整场会话。
  const Ref = typeof WeakRef === 'function' ? WeakRef : undefined
  const objects = new Map()
  const cleanup = Ref && typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(id => {
    if (!objects.get(id)?.deref()) objects.delete(id)
  }) : undefined
  const ids = new WeakMap([[root, 0]])
  let managed = new Set()
  // 子脚本的全局 var 绑定不会随调用方删除沙箱属性而消失。保留绑定，直到脚本再次写入新值才恢复外部属性。
  const variables = new Map()
  let input
  let sequence = 0

  // 只同步 REPL 自己管理的两个结果槽。子端访问器在子端构造，不传入宿主函数或任意 getter。
  if (remote && slots) {
    slots = new types.Map()
    for (const key of ['_', '_error']) {
      const slot = { get: () => slot.value, changed: false }
      slots.set(key, slot)
      defineProperty(root, key, {
        configurable: true, get: slot.get,
        set(value) {
          slot.value = value
          slot.changed = true
        },
      })
    }
  }

  function remember(id, value) {
    ids.set(value, id)
    objects.set(id, Ref ? new Ref(value) : value)
    cleanup?.register(value, id)
  }

  function unsupported(kind) {
    const error = new types.TypeError('Cannot transfer ' + kind + ' between VM contexts')
    error.code = 'ERR_VM_UNSUPPORTED_VALUE'
    throw error
  }

  function attributes(property) {
    return (property.writable ? 1 : 0) | (property.enumerable ? 2 : 0) | (property.configurable ? 4 : 0)
  }

  function kind(value) {
    if (value === root) return 'global'
    if (array(value)) return 'array'
    const prototype = getPrototypeOf(value)
    if (prototype === null) return 'dictionary'
    if (prototype === plain) return 'object'
    if (prototype === types.Map.prototype) return 'map'
    if (prototype === types.Set.prototype) return 'set'
    if (prototype === types.Date.prototype) return 'date'
    if (prototype === types.RegExp.prototype) return 'regexp'
    if (unbox.has(prototype)) return 'boxed'
    if (prototype === Storage.prototype) return 'buffer'
    if (Storage.isView(value)) return 'view'
    if (value instanceof types.Error) return 'error'
    unsupported('a non-plain object')
  }

  // 父侧正编号、子侧负编号。更新既有对象而非替换引用，词法变量持有的别名也能观察到后续修改。
  function pack(result) {
    const nodes = []
    const pending = new types.Set()
    function ref(value) {
      if (value === undefined) return ['u']
      if (typeof value === 'bigint') return ['b', value.toString()]
      if (typeof value === 'number') {
        if (is(value, -0)) return ['n', '-0']
        if (value !== value || value === Infinity || value === -Infinity) return ['n', '' + value]
      }
      if (typeof value === 'function' || typeof value === 'symbol') unsupported(typeof value)
      if (value === null || typeof value !== 'object') return value
      const port = ports?.identify(value)
      if (port) return ['p', ...port]
      let id = ids.get(value)
      if (id === undefined) {
        id = remote ? --sequence : ++sequence
        remember(id, value)
      }
      pending.add(value)
      return ['r', id]
    }
    ref(root)
    // 即使脚本随后删除了全局属性，调用方仍可能持有同一个输入对象。
    if (input) for (const value of input.values()) ref(value)
    const output = ref(result)
    const names = new types.Set()
    for (const value of pending) {
      const tag = kind(value)
      const entries = []
      let data
      if (tag === 'date') data = ref(value.getTime())
      if (tag === 'regexp') data = [value.source, value.flags]
      if (tag === 'boxed') data = ref(unbox.get(getPrototypeOf(value)).call(value))
      if (tag === 'map') data = types.Array.from(value, pair => [ref(pair[0]), ref(pair[1])])
      if (tag === 'set') data = types.Array.from(value, ref)
      if (tag === 'buffer') data = types.Array.from(new Bytes(value))
      if (tag === 'view') {
        const name = viewType.call(value)
        const index = name ? views.findIndex(Type => Type.name === name) : 0
        if (index < 0) unsupported('an unknown view')
        const [storage, offset, length] = getters[index ? 1 : 0]
        data = [index, ref(storage.call(value)), offset.call(value), length.call(value)]
      }
      if (tag === 'error') {
        data = errors.findIndex(Type => getPrototypeOf(value) === Type.prototype)
        if (data < 0) data = 0
      }
      if (value !== root || !remote) {
        for (const key of getOwnPropertySymbols(value)) {
          if (getOwnPropertyDescriptor(value, key).enumerable) unsupported('a symbol key')
        }
      }
      // 非枚举的只读属性也影响脚本的赋值语义。仅读数据描述符，用户访问器不跨上下文执行。
      for (const key of getOwnPropertyNames(value)) {
        if (tag === 'view' && data[0] && +key >= 0 && +key < data[3] && '' + (+key) === key) continue
        if (value === root && original.has(key) && !managed.has(key)) continue
        const property = getOwnPropertyDescriptor(value, key)
        const slot = value === root && slots && slots.get(key)
        if (slot && property?.get === slot.get) {
          entries.push([key, ref(slot.get()), 4, !!slot.changed])
          continue
        }
        if (tag === 'error' && key === 'stack' && stackGetter && property?.get === stackGetter) {
          entries.push([key, ref(stackGetter.call(value)), attributes(property) | 1])
          continue
        }
        if (!property || !hasOwn(property, 'value')) unsupported('an accessor')
        // 子上下文中定义的全局函数继续留在该上下文，不把函数源码或闭包交给宿主。
        if (remote && value === root && typeof property.value === 'function') continue
        const binding = value === root && variables.get(key)
        if (binding?.hidden && is(binding.value, property.value)) continue
        if (binding) {
          binding.hidden = false
          binding.value = undefined
        }
        if (value === root) names.add(key)
        entries.push([key, ref(property.value), binding ? attributes(property) | 4 : attributes(property)])
      }
      nodes.push([ids.get(value), tag, entries, data])
    }
    managed = names
    return [output, nodes]
  }

  function unpack(packet, bindings) {
    const [output, nodes] = packet
    const active = new types.Map()
    // 先分配缓冲区，再按字节偏移构建视图，同一 backing store 在两端只能对应一个对象。
    const ordered = nodes.filter(node => node[1] !== 'view').concat(nodes.filter(node => node[1] === 'view'))
    for (const [id, tag, , data] of ordered) {
      if (active.has(id)) unsupported('a duplicate object identifier')
      let value = id === 0 ? root : Ref ? objects.get(id)?.deref() : objects.get(id)
      if (value === undefined) {
        if (tag === 'array') value = []
        else if (tag === 'object') value = {}
        else if (tag === 'dictionary') value = { __proto__: null }
        else if (tag === 'map') value = new types.Map()
        else if (tag === 'set') value = new types.Set()
        else if (tag === 'date') value = new types.Date(0)
        else if (tag === 'regexp') value = new types.RegExp(data[0], data[1])
        else if (tag === 'boxed') value = types.Object(deref(data))
        else if (tag === 'buffer') value = new Storage(data.length)
        else if (tag === 'view') {
          const [index, storage, offset, length] = data
          const Type = views[index]
          value = new Type(deref(storage), offset, length)
        } else if (tag === 'error') {
          const Type = errors[data]
          value = Type === errors[7] ? new Type([]) : new Type()
        } else unsupported('an unknown object')
        remember(id, value)
      } else if (tag !== kind(value)) unsupported('an incompatible object')
      active.set(id, value)
    }
    function deref(value) {
      if (!array(value)) return value
      if (value[0] === 'p') {
        const port = ports?.obtain(value[1], value[2])
        if (!port) unsupported('an unknown MessagePort')
        return port
      }
      if (value[0] === 'u') return undefined
      if (value[0] === 'b') return types.BigInt(value[1])
      if (value[0] === 'n') return +value[1]
      if (value[0] === 'r' && active.has(value[1])) return active.get(value[1])
      unsupported('an unknown reference')
    }
    for (const [id, tag, entries, data] of nodes) {
      const value = active.get(id)
      const names = new types.Set(entries.map(entry => entry[0]))
      const previous = value === root ? managed : getOwnPropertyNames(value)
      for (const key of previous) {
        if (tag === 'view' && data[0] && +key >= 0 && +key < data[3] && '' + (+key) === key) continue
        if (names.has(key)) continue
        const binding = value === root && variables.get(key)
        if (binding) {
          binding.hidden = true
          binding.value = getOwnPropertyDescriptor(value, key)?.value
        } else if (!deleteProperty(value, key)) unsupported('a non-configurable property')
      }
      if (value === root) managed = names
      if (tag === 'buffer') new Bytes(value).set(data)
      if (tag === 'date') value.setTime(deref(data))
      if (tag === 'map') {
        value.clear()
        for (const [key, item] of data) value.set(deref(key), deref(item))
      }
      if (tag === 'set') {
        value.clear()
        for (const item of data) value.add(deref(item))
      }
      for (const [key, item, attributesMask, assigned] of entries) {
        const next = deref(item)
        const slot = value === root && slots && slots.get(key)
        if (slot && assigned !== undefined) {
          if (remote) {
            slot.value = next
            slot.changed = false
          } else if (assigned) slot.set(next)
          continue
        }
        const property = getOwnPropertyDescriptor(value, key)
        const binding = value === root && variables.get(key)
        if (binding) binding.hidden = false
        const flags = binding && !property?.configurable ? attributesMask & ~4 : attributesMask
        if (property && hasOwn(property, 'value') && is(property.value, next) && attributes(property) === flags) continue
        defineProperty(value, key, {
          __proto__: null,
          value: next,
          writable: !!(flags & 1),
          enumerable: !!(flags & 2),
          configurable: !!(flags & 4),
        })
      }
    }
    if (remote) {
      input = active
      for (const key of bindings ?? []) {
        if (!hasOwn(root, key)) variables.set(key, { hidden: true, value: undefined })
      }
    }
    return deref(output)
  }

  function failed(error) {
    try {
      return stringify({ graph: pack(error), thrown: true })
    } finally {
      input = undefined
    }
  }
  function done(value, repl = false) {
    if (!repl && value instanceof types.Promise) return value.then(done, failed)
    try {
      // REPL 只显示表达式的直接结果。不能跨 isolate 返回 Promise 本身，也不能让它阻塞后续点命令和 EOF。
      if (repl && value instanceof types.Promise) {
        types.Promise.prototype.then.call(value, undefined, () => {})
        unsupported('a Promise')
      }
      return stringify({ graph: pack(value) })
    } catch (error) {
      return failed(error)
    } finally {
      input = undefined
    }
  }
  // 函数只保存在编译它的上下文，返回父端的是上下文内编号及可观察的签名。
  const functions = new types.Map()
  const functionIds = new WeakMap()
  let nextFunction = 0
  function forget(ids) {
    for (const id of ids) {
      functionIds.delete(functions.get(id))
      functions.delete(id)
    }
  }
  async function invoke(packet) {
    try {
      const command = unpack(packet)
      let value = command.id
        ? apply(functions.get(command.id), command.receiver, command.args)
        : compileBody(command.body, command.params, command.extensions, types.Function, defineProperty)
      if (value instanceof types.Promise) value = await value
      if (typeof value !== 'function') return done([0, value])
      let id = functionIds.get(value)
      if (!id) {
        id = ++nextFunction
        functions.set(id, value)
        functionIds.set(value, id)
      }
      return done([id, getOwnPropertyDescriptor(value, 'name')?.value, getOwnPropertyDescriptor(value, 'length')?.value])
    } catch (error) {
      return failed(error)
    }
  }

  let completion
  let thrown = false
  const saved = new types.Map()
  function begin(value) {
    completion = value
    thrown = false
    saved.clear()
  }
  function trap(value) {
    completion = value
    thrown = true
    throw new types.Error('Context script failed')
  }
  function finish(repl = false) {
    const value = completion
    const rejected = thrown
    begin()
    return rejected ? failed(value) : done(value, repl)
  }
  return {
    pack, unpack, done, failed, begin, finish, trap, invoke, forget,
    installPorts(group) {
      ports = group
    },
    // 在 REPL 自己的引擎内装入纯格式化函数，不能向子上下文传递父端模块或调用权限。
    installUtil(create) {
      if (hasOwn(root, 'util')) return
      const { inspect, format, formatWithOptions, stripVTControlCharacters } = create()
      defineProperty(root, 'util', {
        configurable: true, writable: true,
        value: { inspect, format, formatWithOptions, stripVTControlCharacters },
      })
      original.add('util')
    },
    evaluate: remote ? root.eval : undefined,
    capture(value) { completion = value },
    save(key) {
      saved.set(key, completion)
      completion = undefined
    },
    restore(key) {
      completion = saved.get(key)
      saved.delete(key)
    },
    initialize(read) {
      try {
        return read()
      } catch (error) {
        trap(error)
      }
    },
    recover() {
      if (thrown) return finish()
      begin()
      return done()
    },
  }
}
