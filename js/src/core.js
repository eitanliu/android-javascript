import { pathModules } from './paths'
import { assert, partial, same } from './assertions'
import util from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { Console } from './console'
import { utilityMethods } from './util'

export function coreModules(constants) {
  console.Console = Console
  for (const [key, value] of Object.entries(util)) {
    if (key.startsWith('is') && typeof value === 'function') util.types[key] ??= value
  }
  Object.assign(util, {
    TextEncoder, TextDecoder,
    stripVTControlCharacters: stripAnsi,
    isDeepStrictEqual: same,
    isPartialDeepStrictEqual: (left, right) => partial(left, right),
    ...utilityMethods(constants),
  })
  return {
    ...pathModules,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
