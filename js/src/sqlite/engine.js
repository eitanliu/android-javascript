// 资源来自运行库 AAR，和脚本项目的同名文件隔离。并发首次打开共享初始化，失败后允许重试。
export function engineLoader(request) {
  let pending
  async function load(name) {
    const key = await request('runtimeData', [name]).promise
    return android.consumeNamedDataAsArrayBuffer(key)
  }
  async function initialize() {
    const [script, bytes] = await Promise.all([load('sqlite3.js'), load('sqlite3.wasm')])
    const environment = Object.create(globalThis)
    // 独立系统引擎没有浏览器存储目录。配置对象只供官方初始化器使用，不改写脚本的全局配置。
    environment.sqlite3ApiConfig = {
      disable: { vfs: { opfs: true, 'opfs-vfs': true, 'opfs-sahpool': true, 'opfs-wl': true, kvvfs: true } },
    }
    const source = new TextDecoder().decode(new Uint8Array(script))
    const init = new Function('globalThis', source + '\nreturn sqliteDriver.default')(environment)
    const module = await WebAssembly.compile(new Uint8Array(bytes))
    return init({
      instantiateWasm(imports, receive) {
        receive(new WebAssembly.Instance(module, imports), module)
      },
    })
  }
  return () => {
    pending ??= initialize().catch(error => {
      pending = undefined
      throw error
    })
    return pending
  }
}

// 异常不能穿过 SQLite 的 C 调用栈。让引擎先退出当前操作，再向脚本重抛最初的异常。
const failures = new WeakMap()
export function callbackFailure(sqlite, error) {
  if (!failures.has(sqlite)) failures.set(sqlite, error)
}

export function check(sqlite, db, result, message) {
  if (failures.has(sqlite)) {
    const error = failures.get(sqlite)
    failures.delete(sqlite)
    throw error
  }
  const { capi: c } = sqlite
  if (!result || result === c.SQLITE_ROW || result === c.SQLITE_DONE) return result
  const code = db ? c.sqlite3_extended_errcode(db) : result
  const errcode = (code & 255) === (result & 255) ? code : result
  const errstr = c.sqlite3_errstr(errcode)
  throw Object.assign(new Error(message || (db && c.sqlite3_errmsg(db)) || errstr), {
    code: 'ERR_SQLITE_ERROR', errcode, errstr,
  })
}
