const assert = require('node:assert/strict')
const test = require('node:test')
const sandbox = require('./sandbox.cjs')

// 首次同步编解码可以出现在普通函数或异步函数中，先求值实参，再进入函数体，各执行一次。
test('immediateModuleLoaderArguments', async t => {
  for (const prefix of ['', 'async ']) {
    const run = await sandbox()
    t.after(run.close)
    const value = await run(`
      const order = []
      function item(label) {
        order.push(label)
        return label
      }
      const result = await (${prefix}function work(a, require, b) {
        const z = require('node:zlib')
        order.push('body')
        const input = item(a + b)
        return z.brotliDecompressSync(z.brotliCompressSync(input)).toString()
      })(item('a'), require, item('b'))
      return [result, order]
    `, true)
    assert.deepEqual(JSON.parse(value), ['ab', ['a', 'b', 'body', 'ab']])
    assert.deepEqual(run.codecRequests, ['brotli'])
  }
})

// npm 包内的不可变 require 别名从当前包目录解析相对依赖，首次装载完成后缓存同一份 exports。
test('immediateModuleLoaderInPackage', async t => {
  const sources = {
    'node_modules/codec-case/package.json': '{"main":"lib/main.cjs"}',
    'node_modules/codec-case/lib/value.cjs': "module.exports = 'local package'",
    'node_modules/codec-case/lib/main.cjs': `
      const actual = require
      module.exports = ((load, label) => {
        const { brotliCompressSync: encode, brotliDecompressSync: decode } = load('zlib')
        const input = label + ':' + load('./value.cjs')
        return { value: decode(encode(input)).toString() }
      })(actual, 'package')
    `,
  }
  for (const memoryFileSystem of [false, true]) {
    const run = await sandbox(sources, {}, { memoryFileSystem })
    t.after(run.close)
    const value = await run(`
      const first = require('codec-case')
      return [first.value, first === require('codec-case')]
    `, true)
    assert.deepEqual(JSON.parse(value), ['package:local package', true])
    assert.deepEqual(run.codecRequests, ['brotli'])
  }
})

// 未走到的分支保持惰性。自定义函数即便返回与内置模块同名的对象，也不能等待其 thenable。
test('immediateModuleLoaderBoundaries', async t => {
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run(`
    return ((load, used) => used ? load('node:zlib').brotliCompressSync('skip') : 7)(require, false)
  `, true), '7')
  const expression = "load('node:zlib').brotliCompressSync() === token"
  const setup = `
    const token = Promise.resolve('custom')
    const custom = () => ({ brotliCompressSync: () => token })
  `
  for (const source of [
    `return ((load) => ${expression})(custom)`,
    `const require = custom; return ((load) => ${expression})(require)`,
    `return ((load) => { load = custom; return ${expression} })(require)`,
    `return (function(load) { arguments[0] = custom; return ${expression} })(require)`,
    `return (function again(load, next) { return next ? again(custom, false) : ${expression} })(require, true)`,
    `return ((require) => ((load) => ${expression})(require))(custom)`,
    `return ((load) => ${expression})(...[custom])`,
  ]) {
    assert.equal(await run(setup + source, true), 'true', source)
  }
  // 替换发生在编译之后，运行时再次确认传入函数身份，不额外调用 getter。
  const dynamic = await run(setup + `
    let reads = 0
    globalThis.previousToken = token
    Object.defineProperty(globalThis, 'require', {
      configurable: true,
      get() {
        reads++
        return custom
      }
    })
    const first = ((load) => ${expression})(require)
    const returned = ((load) => load('node:zlib').brotliCompressSync())(require)
    return [first, returned === token, reads]
  `, true)
  assert.deepEqual(JSON.parse(dynamic), [true, true, 2])
  assert.equal(await run(`
    return ((load) => load('node:zlib').brotliCompressSync() === previousToken)(require)
  `, true), 'true')
  assert.deepEqual(run.codecRequests, [])
})

// 模块对象若自行接管 require，只调用它自己的加载器一次，不使用原始的包加载逻辑。
test('immediateModuleLoaderHonorsOverride', async t => {
  const run = await sandbox({
    'node_modules/custom-loader/index.js': `
      const token = Promise.resolve(42)
      let calls = 0
      Object.defineProperty(module, 'require', {
        get() {
          calls++
          return () => ({ brotliCompressSync: () => token })
        },
      })
      const original = ((load) => load('node:zlib').brotliCompressSync() === token)(require)
      module.exports = [original, calls]
    `,
  })
  t.after(run.close)
  assert.deepEqual(JSON.parse(await run("require('custom-loader')")), [true, 1])
  assert.deepEqual(run.codecRequests, [])
})
