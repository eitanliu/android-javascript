import { pathModules } from './paths'
import assert from '@jspm/core/nodelibs/assert'
import util from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { Console } from './console'

export function coreModules(constants) {
  console.Console = Console
  for (const [key, value] of Object.entries(util)) {
    if (key.startsWith('is') && typeof value === 'function') util.types[key] ??= value
  }
  Object.assign(util, {
    TextEncoder, TextDecoder,
    stripVTControlCharacters: stripAnsi,
    isDeepStrictEqual(left, right) {
      try {
        assert.deepStrictEqual(left, right)
        return true
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') return false
        throw error
      }
    },
    getSystemErrorName(code) {
      if (!Number.isSafeInteger(code) || code >= 0) throw new RangeError('Expected a negative error number')
      return Object.keys(constants).find(key => key.startsWith('E') && constants[key] === -code)
        ?? 'Unknown system error ' + code
    },
  })
  return {
    ...pathModules,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
