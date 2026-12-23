import path from 'path-browserify'
import { win32 } from 'path-browserify-win32'
import legacyUrl from '@jspm/core/nodelibs/url'
import assert from '@jspm/core/nodelibs/assert'
import util from '@jspm/core/nodelibs/util'
import querystring from '@jspm/core/nodelibs/querystring'
import stripAnsi from 'strip-ansi'
import { URL, URLSearchParams } from 'whatwg-url'

export function coreModules(constants) {
  path.win32 = win32
  win32.posix = path
  const url = {
    ...legacyUrl, URL, URLSearchParams,
    domainToASCII(domain) {
      try {
        return new URL('http://' + domain).hostname
      } catch {
        return ''
      }
    },
  }
  for (const [key, value] of Object.entries(util)) {
    if (key.startsWith('is') && typeof value === 'function') util.types[key] ??= value
  }
  Object.assign(util, {
    TextEncoder, TextDecoder,
    stripVTControlCharacters: stripAnsi,
    getSystemErrorName(code) {
      if (!Number.isSafeInteger(code) || code >= 0) throw new RangeError('Expected a negative error number')
      return Object.keys(constants).find(key => key.startsWith('E') && constants[key] === -code)
        ?? 'Unknown system error ' + code
    },
  })
  return {
    path, 'path/posix': path, 'path/win32': win32,
    url, querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
