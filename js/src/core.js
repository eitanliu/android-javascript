import { pathModules } from './paths'
import { assert, partial, same } from './assertions'
import util from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { installConsole } from './console'
import { utilityMethods } from './util'
import { KeyObject } from './keys'
import { accessors } from './properties'
import punycode from 'punycode/'
import { createTty, sea } from './non-terminal'
import { readline, readlinePromises } from './readline'
import { nodeTest } from './node-test'
import { testReporters } from './test-reporters'

export function coreModules(constants, Socket) {
  installConsole(process)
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
    punycode, sea, tty: createTty(Socket, readline),
    readline, 'readline/promises': readlinePromises,
    test: nodeTest, 'test/reporters': testReporters,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
