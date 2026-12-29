const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const assets = path.join(__dirname, '../../build/javascript-test/javascript/runtime')
const bootstrap = fs.readFileSync(path.join(assets, 'bootstrap.js'), 'utf8')

module.exports = async function sandbox(sources = {}, functions = {}, system = {}) {
  const timers = new Map()
  const confirmations = new Map()
  const codecs = new Map()
  const codecRequests = []
  const runtimeRequests = []
  let sqlite
  const modules = new Map()
  const {
    wasmFiles = {}, fetchTransport, inspectorTransport, socketTransport, childTransport, testFileTransport,
    memoryTransport, ...features
  } = system
  let exit
  const termination = new Promise(resolve => { exit = resolve })
  const port = {
    postMessage(data) {
      const { id, method, args, skip } = JSON.parse(data)
      if (method === 'exit') {
        exit(args[0])
        return
      }
      if (method === 'confirmSocket' || method === 'cancel') {
        confirmations.get(id)?.(method === 'confirmSocket' && !skip)
        confirmations.delete(id)
        if (method === 'confirmSocket') return
        clearTimeout(timers.get(id))
        timers.delete(id)
        return
      }
      const reply = value => port.onmessage({ data: JSON.stringify({ id, ...value }) })
      if (method === 'sqlite') {
        sqlite ??= require('./sqlite-host.cjs')()
        sqlite.perform(...args).then(
          result => reply({ result }),
          error => reply({ result: { error: error.message, code: error.code, errcode: error.errcode, errstr: error.errstr } }),
        )
        return
      }
      if (method === 'memory' && memoryTransport) {
        Promise.resolve().then(() => memoryTransport(...args)).then(
          result => reply({ result }),
          error => reply({ error: error.message, code: error.code }),
        )
        return
      }
      if (method === 'testFile' && testFileTransport) {
        Promise.resolve().then(() => testFileTransport(...args)).then(
          result => reply({ result }),
          error => reply({ error: error.message, code: error.code }),
        )
        return
      }
      if (method === 'fatalReport') {
        queueMicrotask(() => reply({}))
        return
      }
      const socket = method === 'inspectorSocket' ? inspectorTransport : method === 'socket' ? socketTransport : undefined
      if (socket) {
        if (method === 'socket' && args[0] === 'connect') args.push(progress => {
          if (!progress.confirm) return reply({ progress })
          const { promise, resolve } = Promise.withResolvers()
          confirmations.set(id, resolve)
          reply({ progress })
          return promise
        })
        Promise.resolve().then(() => socket(...args)).then(
          result => reply({ result }),
          error => reply({ error: error.message, code: error.code }),
        )
        return
      }
      if (method === 'child' && childTransport) {
        Promise.resolve().then(() => childTransport(id, ...args)).then(
          result => reply({ result }),
          error => reply({ error: error.message, code: error.code }),
        )
        return
      }
      if (method === 'socket' || method === 'websocket' || method === 'inspectorSocket') {
        queueMicrotask(() => reply({ error: 'Socket access denied', code: 'EACCES' }))
        return
      }
      if (method === 'runtimeData') {
        const key = 'resource-' + id
        runtimeRequests.push(args[0])
        modules.set(key, () => {
          if (!['sqlite3.wasm', 'sqlite3.js', 'amaro.js', 'amaro.wasm'].includes(args[0])) throw Error('Unknown test asset')
          return fs.readFileSync(path.join(assets, args[0]))
        })
        queueMicrotask(() => reply({ result: key }))
        return
      }
      if (method === 'codec') {
        codecRequests.push(args[0])
        codecs.set('codec-' + id, args[0])
        queueMicrotask(() => reply({ result: 'codec-' + id }))
        return
      }
      if (method === 'wasm') {
        const key = 'wasm-' + id
        modules.set(key, wasmFiles[args[0]])
        queueMicrotask(() => reply({ result: key }))
        return
      }
      if (method === 'random') {
        queueMicrotask(() => reply({ result: randomBytes(args[0]).toString('base64') }))
        return
      }
      if (method === 'delay') {
        timers.set(id, setTimeout(() => {
          timers.delete(id)
          reply({})
        }, args[0]))
        return
      }
      Promise.resolve().then(() => {
        if (fetchTransport && method.startsWith('fetch')) return fetchTransport(method, args, id)
        return functions[args[0]](...args[1])
      }).then(
        result => reply({ result }),
        error => reply({ error: error.message, code: error.code }),
      )
    },
  }
  const context = vm.createContext({
    android: {
      getNamedPort: async () => port,
      async consumeNamedDataAsArrayBuffer(key) {
        if (modules.has(key)) {
          const load = modules.get(key)
          modules.delete(key)
          return Uint8Array.from(await load()).buffer
        }
        const name = codecs.get(key)
        codecs.delete(key)
        if (!['brotli', 'zstd'].includes(name)) throw new Error('Unknown test codec')
        const file = path.join(assets, name + '.wasm')
        return Uint8Array.from(fs.readFileSync(file)).buffer
      },
    },
  })
  vm.runInContext(bootstrap, context)
  await context.installRuntime(sources, Object.keys(functions), {
    wasmCodecs: true, testFileIsolation: testFileTransport ? true : undefined, ...features, wasmFiles: Object.keys(wasmFiles),
  })
  const run = (...args) => Promise.race([
    context.evaluateScript(...args),
    termination.then(exitCode => { throw Object.assign(new Error('Session exited'), { exitCode }) }),
  ])
  run.codecRequests = codecRequests
  run.runtimeRequests = runtimeRequests
  run.close = () => {
    sqlite?.close()
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
  return run
}
