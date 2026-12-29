import { pathModules } from './paths'
import { assert, partial, same } from './assertions'
import helpers from '@jspm/core/nodelibs/util'
import { querystring } from './querystring'
import stripAnsi from 'strip-ansi'
import { installConsole } from './console'
import { utilityMethods } from './util'
import { utilityTypes } from './util-types'
import { installPromiseCheck } from './async-hooks'
import { accessors } from './properties'
import punycode from 'punycode/'
import { createTty, sea } from './non-terminal'
import { readline, readlinePromises } from './readline'
import { nodeTest } from './node-test'
import { testReporters } from './test-reporters'

export function coreModules(constants, Socket, request, terminal) {
  installConsole(process)
  const types = utilityTypes()
  installPromiseCheck(types.isPromise)
  // 已有脚本仍会从 types 调用旧的 util.isString 等别名，不把它们混入标准 ESM 命名导出。
  for (const [name, value] of Object.entries(helpers)) {
    if (name.startsWith('is') && typeof value === 'function' && !Object.hasOwn(types, name)) {
      Object.defineProperty(types, name, { value, configurable: true, writable: true })
    }
  }
  // 内部依赖仍可使用旧工具。公开 util 和 sys 共享单独的导出表，避免旧名称改变 npm 包的能力判断。
  const util = {
    _extend: helpers._extend, isArray: helpers.isArray, types,
    TextEncoder, TextDecoder,
    stripVTControlCharacters: stripAnsi,
    isDeepStrictEqual: same,
    isPartialDeepStrictEqual: (left, right) => partial(left, right),
    ...utilityMethods(constants),
  }
  Object.assign(helpers, util)
  // 只给公开入口加弃用提示，避免内部依赖先用掉一次性警告。
  util._extend = util.deprecate(helpers._extend,
    'The `util._extend` API is deprecated. Please use Object.assign() instead.', 'DEP0060')
  accessors(util, ['aborted', 'debounce', 'throttle', 'transferableAbortController', 'transferableAbortSignal'])
  return {
    ...pathModules,
    // 内置入口按构建所用 Node 声明版本。独立 npm 模块及其许可保留发行包版本。
    punycode: { ...punycode, version: NODE_PUNYCODE_VERSION },
    sea, tty: createTty(Socket, readline, request, terminal, constants.ECANCELED),
    readline, 'readline/promises': readlinePromises,
    test: nodeTest, 'test/reporters': testReporters,
    querystring, assert, 'assert/strict': assert.strict,
    util, sys: util, 'util/types': util.types, constants, console,
  }
}
