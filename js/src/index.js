import './web-globals'
import { URL, URLSearchParams } from 'whatwg-url'
import buffer from '@jspm/core/nodelibs/buffer'
import events from './events'
import constants from '@jspm/core/nodelibs/constants'
import zlib from '@jspm/core/nodelibs/zlib'
import { cryptoModule } from './crypto'
import { coreModules } from './core'
import stringDecoder from '@jspm/core/nodelibs/string_decoder'
import { streamModules } from './streams'
import { timerPromises } from './timers'
import { diagnosticModules, performance } from './diagnostics'
import { environment } from './environment'
import { connect, installTimers } from './bridge'
import { createLoader } from './modules'
import { fileSystem, memoryFiles } from './files'
import { createFetch, Headers, Request, Response } from './fetch'
import { httpClient } from './http'
import { httpServer } from './http-server'
import { socketModules } from './sockets'
import { execute } from './execute'

function queueMicrotask(callback) {
  if (typeof callback !== 'function') throw new TypeError('Expected a function')
  Promise.resolve().then(() => {
    callback()
  }).catch(error => console.error(String(error)))
}

function invalidCharacter() {
  throw Object.assign(new Error('Invalid character'), { name: 'InvalidCharacterError' })
}

function btoa(value) {
  const text = String(value)
  if (/[^\x00-\xff]/.test(text)) invalidCharacter()
  return buffer.Buffer.from(text, 'latin1').toString('base64')
}

function atob(value) {
  let text = String(value).replace(/[\t\n\f\r ]/g, '')
  if (text.length % 4 === 0) text = text.replace(/={1,2}$/, '')
  if (text.length % 4 === 1 || /[^a-zA-Z0-9+/]/.test(text)) invalidCharacter()
  return buffer.Buffer.from(text, 'base64').toString('latin1')
}

globalThis.installRuntime = async (sources, functions, system = {}) => {
  delete globalThis.installRuntime
  const request = connect(await android.getNamedPort('runtime'))
  const host = Object.create(null)
  for (const name of functions) {
    host[name] = (...args) => request('call', [name, args]).promise
  }
  const timers = installTimers(request)
  timers.promises = timerPromises
  Object.assign(constants, NODE_PORTABLE_CONSTANTS, system.constants)
  const { process, os } = environment(system, constants)
  process.getActiveResourcesInfo = request.resources
  Object.assign(buffer, {
    atob, btoa,
    constants: { MAX_LENGTH: buffer.kMaxLength },
  })
  globalThis.Buffer = buffer.Buffer
  const crypto = await cryptoModule(request)
  crypto.constants = NODE_CRYPTO_CONSTANTS
  globalThis.crypto ??= crypto.webcrypto
  zlib.constants = { ...NODE_ZLIB_CONSTANTS, ...Object.fromEntries(Object.entries(zlib).filter(([name]) => name.startsWith('Z_'))) }
  for (const [key, value] of Object.entries(zlib.constants)) {
    if (!key.startsWith('BROTLI_')) zlib[key] ??= value
  }
  globalThis.performance ??= performance
  Object.assign(globalThis, {
    global: globalThis,
    self: globalThis,
    URL, URLSearchParams,
    Headers, Request, Response, fetch: createFetch(request),
    btoa, atob,
    queueMicrotask, process,
    host: Object.freeze(host),
  })
  const fs = system.memoryFileSystem ? memoryFiles(sources) : fileSystem(request)
  const sockets = socketModules(request, system)
  const loader = createLoader(sources, {
    ...coreModules(constants),
    ...streamModules(buffer),
    ...diagnosticModules,
    ...sockets,
    buffer, events, process, os, timers, crypto, zlib,
    string_decoder: stringDecoder,
    fs, 'fs/promises': fs.promises,
    http: { ...httpClient('http:'), ...httpServer(sockets.net, false) },
    https: { ...httpClient('https:'), ...httpServer(sockets.tls, true) },
    'timers/promises': timerPromises,
  }, system.memoryFileSystem)
  globalThis.require = loader.require
  globalThis.evaluateScript = async (source, body = false) => {
    const result = await (body ? execute(source, loader.execute) : (0, eval)(source))
    return typeof result === 'object' ? JSON.stringify(result) : String(result)
  }
  return 'ready'
}
