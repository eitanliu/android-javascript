const assert = require('node:assert/strict')
const { WASI } = require('node:wasi')
assert.equal(WASI, require('wasi').WASI)
assert.equal(WASI, (await import('node:wasi')).WASI)
assert.throws(() => new WASI(), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => new WASI({ version: 'preview2' }), { code: 'ERR_INVALID_ARG_VALUE' })
for (const option of [{ args: 'x' }, { env: [] }, { preopens: null }, { returnOnExit: 1 }, { stdin: '0' }]) {
  assert.throws(() => new WASI({ version: 'preview1', ...option }), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.throws(() => new WASI({ version: 'preview1', stdin: -1 }), { code: 'ERR_OUT_OF_RANGE' })

// 组装独立 WASM 模块，命令调用 args_sizes_get、fd_write 和 proc_exit，反应器调用 environ_sizes_get。
function fixture(binding, command) {
  const text = value => [value.length, ...Buffer.from(value)]
  function section(id, payload) {
    const size = []
    let length = payload.length
    while (length >= 128) {
      size.push(128 | (length & 127))
      length >>>= 7
    }
    return [id, ...size, length, ...payload]
  }
  const imported = (name, type) => [...text(binding), ...text(name), 0, type]
  const imports = command
    ? [3, ...imported('args_sizes_get', 0), ...imported('fd_write', 1), ...imported('proc_exit', 2)]
    : [1, ...imported('environ_sizes_get', 0)]
  const body = [0, 65, 0, 65, 4, 16, 0, 26]
  if (command) body.push(65, 1, 65, 16, 65, 2, 65, 8, 16, 1, 26, 65, 23, 16, 2, 0)
  body.push(11)
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [
      4, 96, 2, 127, 127, 1, 127, 96, 4, 127, 127, 127, 127, 1, 127,
      96, 1, 127, 0, 96, 0, 0,
    ]),
    ...section(2, imports),
    ...section(3, [1, 3]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...text('memory'), 2, 0, ...text(command ? '_start' : '_initialize'), 0, imports[0]]),
    ...section(10, [1, body.length, ...body]),
  ])
}

for (const version of ['preview1', 'unstable']) {
  const key = version === 'preview1' ? 'wasi_snapshot_preview1' : 'wasi_unstable'
  const host = new WASI({ version, args: ['app', '中文', 7], env: { LANG: '中文', SKIP: undefined, X: 4 } })
  const api = host.wasiImport
  assert.equal(host.getImportObject()[key], api)
  assert.throws(() => api.args_sizes_get(0, 4), { code: 'ERR_WASI_NOT_STARTED' })
  const { instance } = await WebAssembly.instantiate(fixture(key, true), host.getImportObject())
  const memory = instance.exports.memory
  const view = new DataView(memory.buffer)
  const bytes = new Uint8Array(memory.buffer)
  bytes.set(Buffer.from('wasi\n'), 64)
  for (const [offset, value] of [[16, 64], [20, 2], [24, 66], [28, 3]]) view.setUint32(offset, value, true)
  assert.equal(host.start(instance), 23)
  assert.equal(view.getUint32(0, true), 3)
  assert.equal(view.getUint32(4, true), 13)
  assert.equal(view.getUint32(8, true), 5)
  assert.equal(api.args_get(32, 128), 0)
  assert.equal(view.getUint32(36, true), 132)
  assert.equal(Buffer.from(bytes.subarray(128, 141)).toString(), 'app\0中文\x007\0')
  assert.equal(api.environ_sizes_get(0, 4), 0)
  assert.equal(view.getUint32(0, true), 2)
  assert.equal(view.getUint32(4, true), 16)
  assert.equal(api.environ_get(32, 128), 0)
  assert.equal(Buffer.from(bytes.subarray(128, 144)).toString(), 'LANG=中文\0X=4\0')
  assert.equal(api.fd_prestat_get(3, 100), 8)
  assert.equal(api.fd_fdstat_get(1, 100), 0)
  assert.equal(api.fd_write(9, 16, 1, 8), 8)
  assert.equal(api.fd_write(1, 65535, 1, 8), 61)
  assert.equal(api.args_sizes_get(65534, 4), 61)
  assert.equal(api.args_sizes_get(-1, 4), 28)
  assert.equal(api.args_sizes_get('0', 4), 28)
  assert.equal(api.args_sizes_get(0), 28)
  assert.equal(api.path_open(3, 0, 0, 0, 0, 0n, 0n, 0, 0), 8)
  assert.equal(api.sched_yield(), 0)
  assert.equal(api.clock_time_get(0, 1n, 160), 0)
  assert.ok(view.getBigUint64(160, true) > 0n)
  assert.equal(api.clock_time_get(9, 1n, 160), 28)
  assert.equal(api.random_get(192, 32), 0)
  assert.ok(bytes.subarray(192, 224).some(value => value !== 0))
  memory.grow(1)
  assert.equal(api.args_sizes_get(65536, 65540), 0)
  assert.equal(new DataView(memory.buffer).getUint32(65536, true), 3)
  assert.throws(() => host.start(instance), { code: 'ERR_WASI_ALREADY_STARTED' })

  const reactor = new WASI({ version, env: { A: 1 } })
  const other = await WebAssembly.instantiate(fixture(key, false), reactor.getImportObject())
  assert.equal(reactor.initialize(other.instance), undefined)
  const env = new DataView(other.instance.exports.memory.buffer)
  assert.equal(env.getUint32(0, true), 1)
  assert.equal(env.getUint32(4, true), 4)
  assert.throws(() => new WASI({ version }).initialize(instance), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => new WASI({ version }).start(other.instance), { code: 'ERR_INVALID_ARG_TYPE' })
}

const detached = new WASI({ version: 'preview1' })
const empty = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)))
assert.throws(() => detached.initialize(empty), { code: 'ERR_INVALID_ARG_TYPE' })
detached.finalizeBindings(empty, { memory: new WebAssembly.Memory({ initial: 1 }) })
assert.equal(detached.wasiImport.args_sizes_get(0, 4), 0)
'ok'
