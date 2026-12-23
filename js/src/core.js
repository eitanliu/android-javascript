import { pathModules } from './paths'
import { assert, partial, same } from './assertions'
import util from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { Console } from './console'
import { utilityMethods } from './util'
import { KeyObject } from './keys'
import { accessors } from './properties'

export function coreModules(constants) {
  console.Console = Console
  util.types.isKeyObject = value => value instanceof KeyObject
  util.types.isCryptoKey = value => typeof CryptoKey === 'function' && value instanceof CryptoKey
  util.types.isFloat16Array = value => typeof Float16Array === 'function' && value instanceof Float16Array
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
  accessors(util, ['aborted', 'debounce', 'throttle', 'transferableAbortController', 'transferableAbortSignal'])
  return {
    ...pathModules,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
