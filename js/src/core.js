import { pathModules } from './paths'
import { assert, partial, same } from './assertions'
import util from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { installConsole } from './console'
import { utilityMethods } from './util'
import { utilityTypes } from './util-types'
import { accessors } from './properties'
import punycode from 'punycode/'
import { createTty, sea } from './non-terminal'
import { readline, readlinePromises } from './readline'
import { nodeTest } from './node-test'
import { testReporters } from './test-reporters'

export function coreModules(constants, Socket, request, terminal) {
  installConsole(process)
  util.types = utilityTypes()
  // 已有脚本仍会从 types 调用旧的 util.isString 等别名，不把它们混入标准 ESM 命名导出。
  for (const [name, value] of Object.entries(util)) {
    if (name.startsWith('is') && typeof value === 'function' && !Object.hasOwn(util.types, name)) {
      Object.defineProperty(util.types, name, { value, configurable: true, writable: true })
    }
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
    punycode, sea, tty: createTty(Socket, readline, request, terminal, constants.ECANCELED),
    readline, 'readline/promises': readlinePromises,
    test: nodeTest, 'test/reporters': testReporters,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
