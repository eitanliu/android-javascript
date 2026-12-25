import { createRequire, syncBuiltinESMExports } from 'node:module'
import { inspect } from 'node:util'
import {
  ASYMMETRIC_MATCHERS_OBJECT, ChaiStyleAssertions, GLOBAL_EXPECT, JestAsymmetricMatchers, JestChaiExpect,
  JestExtend, chai, customMatchers, setState,
} from '@vitest/expect'
import { restoreAllMocks, spyOn } from '@vitest/spy'
import fakeTimers from '@sinonjs/fake-timers'
export { expectTypeOf } from 'expect-type'

// 测试运行器只负责注册、等待和清理。匹配器、断言、桩函数和模拟时钟使用实际发布的测试库。
for (const plugin of [JestExtend, JestChaiExpect, ChaiStyleAssertions, JestAsymmetricMatchers]) chai.use(plugin)
export const expect = Object.assign(
  (actual, message) => chai.expect(actual, message), chai.expect, globalThis[ASYMMETRIC_MATCHERS_OBJECT],
)
globalThis[GLOBAL_EXPECT] = expect
setState({ assertionCalls: 0 }, expect)
expect.extend = matchers => chai.expect.extend(expect, matchers)
expect.extend(customMatchers)
expect.unreachable = message => chai.assert.fail(message ?? 'Unexpected branch')

const tests = []
const suites = []
const setup = []
const teardown = []
const finished = []
const cleanup = []
const schedule = globalThis.setTimeout
const cancel = globalThis.clearTimeout
const mocked = []
const originals = new Map()
const environment = new Map()
const requireModule = createRequire(import.meta.url)
let clock

export const vi = {
  spyOn,
  restoreAllMocks,
  hoisted: factory => factory(),
  importActual: async name => originals.get(name) ?? requireModule(name),
  // 用例通过原始模块注入文件竞态和慢写入。修改只作用于这一组独占的进程或会话。
  mock(name, factory) {
    if (name.startsWith('node:')) {
      mocked.push(async () => {
        const api = requireModule(name)
        const original = { ...api }
        originals.set(name, original)
        const changes = await factory(() => Promise.resolve(original))
        for (const key of Object.keys(changes)) {
          if (changes[key] !== original[key]) api[key] = changes[key]
        }
        syncBuiltinESMExports()
      })
      return
    }
    // 依赖隔离用例在导入之前已排除模块，在此确认它确实无法解析。
    try {
      requireModule.resolve(name)
    } catch {
      return
    }
    factory()
  },
  stubEnv(key, value) {
    if (!environment.has(key)) environment.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  },
  unstubAllEnvs() {
    for (const [key, value] of environment) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    environment.clear()
  },
  useFakeTimers(options) { clock = fakeTimers.install(options) },
  useRealTimers() {
    clock?.uninstall()
    clock = undefined
  },
  getTimerCount: () => clock.countTimers(),
  advanceTimersByTime: ms => clock.tick(ms),
}

export function describe(name, register) {
  const start = setup.length
  const end = teardown.length
  suites.push(name)
  try {
    register()
  } finally {
    setup.length = start
    teardown.length = end
    suites.pop()
  }
}
describe.each = rows => (name, register) => {
  for (const row of rows) describe(name.replace('$name', () => inspect(row.name)), () => register(row))
}

export function it(name, run) {
  tests.push({ name: [...suites, name].join(' '), run, setup: setup.slice(), teardown: teardown.slice() })
}
it.each = rows => (name, execute) => {
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row]
    let index = 0
    const title = name.replace(/%[sj]/g, type => type === '%s' ? String(args[index++]) : JSON.stringify(args[index++]))
    it(title, () => execute(...args))
  }
}
it.skipIf = skip => (name, run) => it(name, skip ? undefined : run)
it.runIf = condition => it.skipIf(!condition)
export { it as test }

export function beforeAll(callback) {
  let complete = false
  setup.push(async () => {
    if (!complete) {
      await callback()
      complete = true
    }
  })
}
export function afterEach(callback) {
  teardown.push(callback)
}
export function afterAll(callback) {
  cleanup.push(async () => { await callback() })
}
export { beforeAll as beforeEachFile, afterAll as afterEachFile, afterEach as afterEachTest }
export function onTestFinished(callback) {
  finished.push(callback)
}

export async function runTests() {
  const results = []
  for (const install of mocked) await install()
  for (const item of tests) {
    const result = { name: item.name, status: item.run ? 'passed' : 'skipped' }
    results.push(result)
    if (!item.run) continue
    let timer
    let failure
    try {
      setState({ assertionCalls: 0, currentTestName: item.name }, expect)
      for (const run of item.setup) await run()
      const timeout = new Promise((_, reject) => {
        timer = schedule(() => reject(Error('Case timed out')), 120000)
      })
      await Promise.race([item.run(), timeout])
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    } finally {
      cancel(timer)
      for (const close of [...item.teardown, ...finished.splice(0)].reverse()) {
        try {
          await close()
        } catch (error) {
          failure ??= error instanceof Error ? error : new Error(String(error))
        }
      }
      vi.useRealTimers()
      vi.unstubAllEnvs()
      restoreAllMocks()
    }
    if (failure) {
      const unavailable = failure.code === 'ERR_UNAVAILABLE_ENGINE_PROBE'
      result.status = unavailable ? 'unavailable' : 'failed'
      result.error = unavailable ? failure.feature : String(failure.stack ?? failure)
      if (Array.isArray(failure.actual) && failure.actual.every(Number.isFinite)) result.actual = failure.actual
    }
  }
  for (const close of cleanup.reverse()) await close()
  console.log({ results })
}
