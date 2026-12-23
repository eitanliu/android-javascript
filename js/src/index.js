import 'fast-text-encoding'
import { URL, URLSearchParams } from 'whatwg-url'
import { AbortController, AbortSignal } from 'abort-controller/dist/abort-controller.mjs'
import buffer from 'buffer'
import events from 'events'
import path from 'path-browserify'
import stream from 'stream-browserify'
import stringDecoder from 'string_decoder'
import { connect, installTimers } from './bridge'
import { createLoader } from './modules'
import { fileSystem } from './files'
import { createFetch, Headers, Request, Response } from './fetch'
import { httpClient } from './http'
import { execute } from './execute'

globalThis.installRuntime = async (sources, functions) => {
  delete globalThis.installRuntime
  const request = connect(await android.getNamedPort('runtime'))
  const host = Object.create(null)
  for (const name of functions) {
    host[name] = (...args) => request('call', [name, args]).promise
  }
  const timers = installTimers(request)
  const fs = fileSystem(request)
  const queueMicrotask = callback => Promise.resolve().then(callback).catch(error => console.error(String(error)))
  const process = {
    env: Object.create(null),
    platform: 'android',
    cwd: () => '/',
    nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  }
  Object.assign(globalThis, {
    global: globalThis,
    self: globalThis,
    URL, URLSearchParams, AbortController, AbortSignal,
    Headers, Request, Response, fetch: createFetch(request),
    Buffer: buffer.Buffer,
    btoa: text => buffer.Buffer.from(text, 'latin1').toString('base64'),
    atob: value => buffer.Buffer.from(value, 'base64').toString('latin1'),
    queueMicrotask, process,
    host: Object.freeze(host),
    require: createLoader(sources, {
      buffer, events, path, 'path/posix': path, process, timers, stream,
      string_decoder: stringDecoder,
      fs, 'fs/promises': fs.promises,
      http: httpClient('http:'), https: httpClient('https:'),
      url: { URL, URLSearchParams },
      util: { TextEncoder, TextDecoder },
      'timers/promises': {
        setTimeout: (delay, value) => new Promise(resolve => setTimeout(resolve, delay, value)),
      },
    }),
  })
  globalThis.evaluateScript = async (source, body = false) => {
    const result = await (body ? execute(source) : (0, eval)(source))
    return typeof result === 'object' ? JSON.stringify(result) : String(result)
  }
  return 'ready'
}
