// 系统端口不能传递引擎对象。只随存活的模块保留编译输入，不把实例、导入对象或宿主函数传到另一会话。
const sources = new WeakMap()
const NativeModule = globalThis.WebAssembly?.Module

export function isModule(value) {
  return NativeModule && value instanceof NativeModule
}

function snapshot(input, options) {
  let bytes
  if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input)
  else return
  const source = { bytes: bytes.slice(), options: {} }
  if (options != null) {
    // 由引擎决定是否访问编译选项，每个属性只从调用方读取一次。
    source.parameters = {
      get builtins() {
        const list = options.builtins
        if (Array.isArray(list)) source.options.builtins = list.filter(item => typeof item === 'string')
        return list
      },
      get importedStringConstants() {
        const name = options.importedStringConstants
        if (typeof name === 'string') source.options.importedStringConstants = name
        return name
      },
    }
  }
  return source
}

function remember(module, source) {
  if (source) sources.set(module, { bytes: source.bytes, options: source.options })
  return module
}

export function moduleSource(module) {
  const source = sources.get(module)
  if (!source) throw new DOMException('No compilation source for WebAssembly.Module', 'DataCloneError')
  return source
}

export function restoreModule(source) {
  return remember(new NativeModule(source.bytes, source.options), source)
}

async function responseBytes(input) {
  const response = await input
  if (!(response instanceof Response)) {
    throw Object.assign(new TypeError('Expected a Response or Promise of Response'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  const type = response.headers.get('content-type')
  let reason
  if (type !== 'application/wasm') reason = "unsupported MIME type '" + type + "'"
  else if (!response.ok) reason = 'status code ' + response.status
  else if (response.bodyUsed || response.body?.locked) reason = 'already been used'
  if (reason) throw Object.assign(new TypeError('WebAssembly response has ' + reason), { code: 'ERR_WEBASSEMBLY_RESPONSE' })
  return response.arrayBuffer()
}

export function installWasmModules() {
  if (!NativeModule) return
  const wasm = WebAssembly
  const Module = new Proxy(NativeModule, {
    construct(target, args, receiver) {
      const source = snapshot(args[0], args[1])
      if (source?.parameters) args[1] = source.parameters
      return remember(Reflect.construct(target, args, receiver), source)
    },
  })
  wasm.Module = Module
  NativeModule.prototype.constructor = Module
  for (const name of ['compile', 'instantiate']) {
    const index = name === 'compile' ? 1 : 2
    wasm[name] = new Proxy(wasm[name], {
      async apply(target, receiver, args) {
        const source = snapshot(args[0], args[index])
        if (source?.parameters) args[index] = source.parameters
        const result = await Reflect.apply(target, receiver, args)
        if (source) remember(name === 'compile' ? result : result.module, source)
        return result
      },
    })
  }
  // Response 由运行库提供，等正文完整交付后再调用原生编译器。
  wasm.compileStreaming = async function compileStreaming(input, options = undefined) {
    return wasm.compile(await responseBytes(input), options)
  }
  wasm.instantiateStreaming = async function instantiateStreaming(input, imports = undefined, options = undefined) {
    return wasm.instantiate(await responseBytes(input), imports, options)
  }
}
