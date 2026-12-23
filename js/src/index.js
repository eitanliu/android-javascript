import 'fast-text-encoding'
import { URL, URLSearchParams } from 'whatwg-url'
import { AbortController, AbortSignal } from 'abort-controller/dist/abort-controller.mjs'
import buffer from 'buffer'
import events from 'events'
import constants from '@jspm/core/nodelibs/constants'
import { coreModules } from './core'
import stream from 'stream-browserify'
import stringDecoder from 'string_decoder'
import { connect, installTimers } from './bridge'
import { createLoader } from './modules'
import { fileSystem } from './files'
import { createFetch, Headers, Request, Response } from './fetch'
import { httpClient } from './http'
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

globalThis.installRuntime = async (sources, functions) => {
  delete globalThis.installRuntime
  const request = connect(await android.getNamedPort('runtime'))
  const host = Object.create(null)
  for (const name of functions) {
    host[name] = (...args) => request('call', [name, args]).promise
  }
  const timers = installTimers(request)
  const fs = fileSystem(request)
  const process = {
    env: Object.create(null),
    argv: ['android-javascript'],
    platform: 'android',
    cwd: () => '/',
    nextTick(fn, ...args) {
      if (typeof fn !== 'function') throw new TypeError('Expected a function')
      queueMicrotask(() => fn(...args))
    },
  }
  Object.assign(globalThis, {
    global: globalThis,
    self: globalThis,
    URL, URLSearchParams, AbortController, AbortSignal,
    Headers, Request, Response, fetch: createFetch(request),
    Buffer: buffer.Buffer,
    btoa, atob,
    queueMicrotask, process,
    host: Object.freeze(host),
    require: createLoader(sources, {
      ...coreModules(constants),
      buffer, events, process, timers, stream,
      string_decoder: stringDecoder,
      fs, 'fs/promises': fs.promises,
      http: httpClient('http:'), https: httpClient('https:'),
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
