import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import officialHarness from '../common.cjs'
import { NodeReferenceAdapter } from '../node.mjs'
import { discoverOfficial, officialCases } from '../official.mjs'
import { executeSuite } from '../protocol.mjs'

async function tree(t, sources) {
  const root = await mkdtemp(join(tmpdir(), 'official-fixtures-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries({ 'common/index.js': '', ...sources })) {
    const path = join(root, 'test', file)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, source)
  }
  return { root, catalog: await discoverOfficial(root) }
}

// 同名文件、普通已审阅文件和未知模块均不能凭额外启动参数进入实验流分组。
test('streamIterationRequiresPinnedSource', async t => {
  const source = "// Flags: --experimental-stream-iter\nrequire('stream/iter'); require('node:zlib/iter')"
  const { root, catalog } = await tree(t, {
    'parallel/test-stream-iter-from-sync.js': source,
    'parallel/test-path-join.js': source,
    'parallel/test-stream-iter-disabled.js': "require('../common')",
    'parallel/test-stream-iter-broadcast-waiter-cleanup.js': source,
  })
  const changed = catalog.tests.find(item => item.filename.endsWith('from-sync.js'))
  assert.deepEqual(changed.modules, ['node:stream/iter', 'node:zlib/iter'])
  assert.equal(changed.runnable, false)
  assert.equal(catalog.tests.find(item => item.filename.endsWith('disabled.js')).category, 'permission')
  assert.equal(catalog.tests.find(item => item.filename.endsWith('cleanup.js')).category, 'v8-specific')
  assert.deepEqual(await officialCases(root, catalog), [])
})

// 即使文件名与本地地址样本相同，正文或启动参数改变后也必须回到未授权分类。
test('localAddressAndEventSourceSamplesRequireReviewedDigests', async t => {
  const { catalog } = await tree(t, {
    'parallel/test-net-isip.js': "require('net').isIP('127.0.0.1')",
    'parallel/test-blocklist.js': "new (require('net').BlockList)()",
    'parallel/test-socketaddress.js': "new (require('net').SocketAddress)()",
    'parallel/test-eventsource.js': '// Flags: --experimental-eventsource\nvoid typeof EventSource',
    'parallel/test-eventsource-disabled.js': 'void typeof EventSource',
  })
  for (const item of catalog.tests) {
    assert.equal(item.runnable, false)
    if (item.imports.includes('net')) assert.equal(item.category, 'network')
  }
})

// 模拟端口事件分发器捕获了监听器异常。即使回调次数正确，测试仍必须保留原异常。
test('messagePortMustCallRequiresSuccessfulCompletion', async () => {
  const { port1, port2 } = new MessageChannel()
  const error = Error('callback failed')
  try {
    const execute = officialHarness(createRequire(import.meta.url), 'test/parallel/test-blocklist-clone.js')
    await assert.rejects(execute(load => {
      const listener = load('../common').mustCall(() => { throw error })
      assert.throws(() => listener.call(port1), cause => cause === error)
    }), cause => cause === error)
  } finally {
    port1.close()
    port2.close()
  }
})

// 扫描不执行脚本。解构和重命名保留原 API，局部同名对象不能成为覆盖证据。
test('officialDiscovery', async t => {
  const { catalog } = await tree(t, {
    'parallel/test-path-join.js': `
      const {posix: p} = require("node:path")
      p.join("a", "b")
      function local(p) { return p.notFromNode() }
      function shadow(ReadableStream) { return ReadableStream.local() }
      ReadableStream.prototype.getReader
    `,
    'parallel/test-unreviewed.mjs': "import {readFile as read} from 'fs'; read('file'); throw Error()",
    'parallel/test-internal.js': "require('internal/test/binding')",
    'parallel/test-addon.js': "require('./lib.node')",
    'parallel/test-dynamic.js': "require(process.argv[2])",
    'internet/test-site.js': "require('node:http')",
    'parallel/test-http2-getpackedsettings.js': "require('node:http2').getPackedSettings()",
    'parallel/test-http2-perform-server-handshake.js': "require('node:http2').performServerHandshake",
    'parallel/test-inspector-module.js': "require('inspector').Session",
    'parallel/test-inspector-open-port-integer-overflow.js': "require('node:inspector').open",
    'parallel/test-tty-stdin-pipe.js': "require('node:worker_threads').Worker",
    'parallel/test-unreviewed-worker.js': "require('worker_threads').isMainThread",
    'parallel/test-unreviewed-inspector.js': "require('node:inspector/promises').Session",
    'parallel/test-v8-startup-snapshot-api.js': "require('node:v8').startupSnapshot",
    'parallel/test-cluster-setup-primary-emit.js': "require('node:cluster').setupPrimary()",
    'parallel/test-cluster-setup-primary.js': "require('cluster')",
    'parallel/test-fs-promises-exists.js': "require('node:fs/promises')",
    'parallel/test-v8-deserialize-buffer.js': "require('node:v8')",
    'parallel/test-vm-static-this.js': "require('node:vm')",
    'parallel/test-vm-strict-mode.js': "require('node:vm').runInContext",
    'parallel/test-querystring.js': "require('vm').runInNewContext",
    'fixtures/test-other.js': "throw Error()",
  })
  const byName = name => catalog.tests.find(item => item.filename.endsWith(name))
  assert.equal(catalog.tests.length, 21)
  const path = byName('test-path-join.js')
  assert.deepEqual(path.apis, ['global.ReadableStream.prototype.getReader', 'node:path.posix.join'])
  assert.deepEqual(catalog.byModule['node:path'], [path.id])
  assert.equal(path.runnable, true)
  assert.deepEqual(byName('test-unreviewed.mjs').apis, ['node:fs.readFile'])
  assert.equal(byName('test-unreviewed.mjs').category, 'permission')
  assert.equal(byName('test-internal.js').category, 'internal')
  assert.equal(byName('test-addon.js').category, 'native-addon')
  assert.equal(byName('test-dynamic.js').category, 'unsupported')
  assert.equal(byName('test-site.js').category, 'network')
  assert.equal(byName('test-http2-getpackedsettings.js').category, 'network')
  assert.equal(byName('test-http2-perform-server-handshake.js').category, 'network')
  assert.equal(byName('test-inspector-module.js').category, 'v8-specific')
  assert.equal(byName('test-inspector-open-port-integer-overflow.js').category, 'v8-specific')
  assert.equal(byName('test-tty-stdin-pipe.js').category, 'permission')
  assert.equal(byName('test-unreviewed-worker.js').category, 'permission')
  assert.equal(byName('test-unreviewed-inspector.js').category, 'v8-specific')
  assert.equal(byName('test-v8-startup-snapshot-api.js').category, 'v8-specific')
  assert.equal(byName('test-cluster-setup-primary-emit.js').category, 'permission')
  assert.equal(byName('test-cluster-setup-primary.js').category, 'permission')
  assert.equal(byName('test-fs-promises-exists.js').category, 'permission')
  assert.equal(byName('test-v8-deserialize-buffer.js').category, 'v8-specific')
  assert.equal(byName('test-vm-static-this.js').category, 'v8-specific')
  assert.equal(byName('test-vm-strict-mode.js').category, 'v8-specific')
  assert.equal(byName('test-querystring.js').category, 'v8-specific')
})

// 已导出的本地会话若返回错误值，探测必须失败并释放连接，不能当成跳过或修改进程特性。
test('officialInspectorProbeFailure', async () => {
  const require = createRequire(import.meta.url)
  const environment = Object.assign(new EventEmitter(), { platform: 'android', features: { inspector: false } })
  const harness = new Function('process', 'return (' + officialHarness.toString() + ')')(environment)
  const events = []
  class BrokenSession {
    connect() {
      events.push('connect')
    }
    post(method, params, callback) {
      events.push(method)
      callback(null, { result: { type: 'number', value: 3 } })
    }
    disconnect() {
      events.push('disconnect')
    }
  }
  const load = name => {
    if (name === 'node:module') return { isBuiltin: id => id === 'node:inspector' }
    if (name === 'node:inspector') return { Session: BrokenSession }
    return require(name)
  }
  for (const file of ['test-inspector-module.js', 'test-inspector-open-port-integer-overflow.js']) {
    events.length = 0
    const run = harness(load, 'test/parallel/' + file)
    await assert.rejects(run(() => events.push('test')), { code: 'ERR_ASSERTION', actual: 3, expected: 2 })
    assert.deepEqual(events, ['connect', 'Runtime.evaluate', 'disconnect'])
    assert.equal(environment.features.inspector, false)
  }
})

// 域处理器必须实际接收监视器看到的异常，不能因为安装了处理器就放过错误或缺失的断言。
test('officialDomainExceptionHandling', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-domain-nexttick.js': `
      const d = require('domain').create()
      const expected = Error('captured')
      d.on('error', require('../common').mustCall(e => require('assert').strictEqual(e, expected)))
      d.run(() => process.nextTick(() => { throw expected }))
    `,
    'parallel/test-domain-timer.js': `
      const d = require('domain').create()
      d.on('error', () => {})
      d.run(() => setTimeout(() => { throw Error('unverified') }, 1))
    `,
    'parallel/test-domain-bind-timeout.js': `
      const d = require('domain').create()
      d.on('error', require('../common').mustCall(() => require('assert').fail('wrong error')))
      setTimeout(d.bind(() => { throw Error('captured') }), 1)
    `,
  })
  const rows = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  const row = name => rows.find(item => item.id.endsWith(name))
  assert.equal(row('nexttick.js').status, 'pass')
  assert.equal(row('timer.js').error.message, 'unverified')
  // 原生进程在域错误处理器内部再次抛错时直接退出，断言内容在标准错误中。
  const failure = row('bind-timeout.js')
  assert.equal(failure.status, 'fail')
  assert.notEqual(failure.exitCode, 0)
  assert.match(failure.stderr, /AssertionError.*wrong error/)
})

// 模块脚本复用目标内置模块的默认、命名和命名空间导入。顶层异步断言失败不得提前交付结果。
test('officialModuleImports', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-whatwg-readablestream.mjs': `
      import { mustCall } from '../common/index.mjs'
      import assert from 'node:assert/strict'
      import * as path from 'node:path'
      import { setImmediate as tick } from 'node:timers/promises'
      assert.equal(this, undefined)
      const value = await tick(path.join('a', 'b'))
      mustCall(result => assert.equal(result, path.normalize('a/b')))(value)
    `,
    'parallel/test-performance-timeline.mjs': `
      import '../common/index.mjs'
      await Promise.reject(Error('awaited rejection'))
    `,
  })
  const rows = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  assert.equal(rows.find(row => row.id.endsWith('readablestream.mjs')).status, 'pass')
  assert.equal(rows.find(row => row.id.endsWith('timeline.mjs')).error.message, 'awaited rejection')
})

// 不要在上游回调执行前创建用于收尾的定时器，否则会污染被测进程的资源列表。
test('officialTimerResourceAccounting', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-process-getactiveresources-track-interval-lifetime.js': `
      const check = require('../common').mustCall(() => {
        const resources = process.getActiveResourcesInfo()
        require('assert').strictEqual(resources.filter(name => name === 'Timeout').length, 1)
      })
      setTimeout(check, 12)
    `,
  })
  const [row] = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  assert.equal(row.status, 'pass')
})

// 当前上下文用例必须登记新增的全局值，未登记属性在收尾时失败。
test('officialGlobalLeakCheck', async t => {
  const { root, catalog } = await tree(t, {
    'common/index.js': 'function allowGlobals(...values) { for (const value of values) knownGlobals.add(value) }',
    'parallel/test-path-join.js': `
      globalThis.registered = {}
      require('../common').allowGlobals(globalThis.registered)
    `,
    'parallel/test-path-extname.js': `
      require('../common').allowGlobals({})
      globalThis.forgotten = {}
    `,
  })
  const rows = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  assert.equal(rows.find(row => row.id.endsWith('join.js')).status, 'pass')
  assert.match(rows.find(row => row.id.endsWith('extname.js')).error.message, /forgotten/)
})

// 同版标准流辅助文件需要真正执行，捕获内容与原输出均应保留。
test('officialStdioFixture', async t => {
  const { root, catalog } = await tree(t, {
    'common/hijackstdio.js': `
      module.exports = fn => {
        const write = process.stdout.write
        process.stdout.write = function (chunk) {
          fn(chunk)
          return write.call(this, chunk)
        }
      }
    `,
    'parallel/test-console-group.js': `
      const common = require('../common')
      require('../common/hijackstdio')(common.mustCall(data => require('assert').strictEqual(data, 'hello')))
      process.stdout.write('hello')
    `,
  })
  const [row] = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  assert.equal(row.status, 'pass')
  assert.equal(row.stdout, 'hello')
})

// 截止到异步断言和定时器都结束再比较。额外调用、未调用、拒绝、显式跳过与成功相互独立。
test('officialAssertionLifecycle', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-path.js': "require('../common').mustCall()",
    'parallel/test-path-join.js': "const done = require('../common').mustCall(); done(); done()",
    'parallel/test-path-extname.js': "setTimeout(require('../common').mustCall(), 20)",
    'parallel/test-path-dirname.js': `
      const {test} = require('node:test')
      test('one', () => require('assert').strictEqual(__dirname.endsWith('parallel'), true))
      test('skipped', {skip:true}, () => { throw Error('skipped test ran') })
    `,
    'parallel/test-path-isabsolute.js': "require('node:test')('skip', {skip:true}, () => {})",
    'parallel/test-path-relative.js': `
      Promise.resolve().then(() => { throw Error('delayed rejection') })
      require('assert').ok(true)
    `,
    'parallel/test-path-normalize.js': `
      const { isWindows } = require('../common')
      async function main() {
        require('assert').strictEqual(typeof isWindows, 'boolean')
      }
      main()
      {
        const main = () => {}
        main()
        Promise.resolve().then(() => {
          require('assert').rejects(Promise.resolve(), /missing rejection/)
        })
      }
    `,
  })
  const cases = await officialCases(root, catalog)
  // 原生环境会额外捕获未处理的拒绝，独立核对两层观察器以免漏测系统引擎的异步收尾。
  const nested = cases.find(item => item.filename.endsWith('test-path-normalize.js'))
  assert.equal(nested.conditional, true)
  assert.equal(nested.source.match(/__observePromise\(/g).length, 3)
  assert.equal(nested.source.match(/__observePromise\(main\(\)\)/g).length, 1)
  const results = await executeSuite(new NodeReferenceAdapter(), cases)
  const row = suffix => results.find(item => item.id.endsWith(suffix))
  assert.equal(results.length, 7)
  assert.equal(row('test-path.js').status, 'fail')
  assert.equal(row('test-path-join.js').status, 'fail')
  assert.equal(row('test-path-extname.js').status, 'pass')
  assert.equal(row('test-path-isabsolute.js').status, 'skip')
  assert.deepEqual(JSON.parse(row('test-path-dirname.js').value), { passed: 1, skipped: 1 })
  assert.equal(row('test-path-relative.js').error.message, 'delayed rejection')
  assert.equal(row('test-path-normalize.js').error.code, 'ERR_ASSERTION')
  await writeFile(join(root, 'test/parallel/test-path.js'), 'throw Error()')
  await assert.rejects(officialCases(root, catalog), /changed after discovery/)
})

// 同步压缩保留真实模块入口，子用例仍由两端共用的登记器收集，不能让原生与设备默认报告器各自写标准输出。
test('codecCallsKeepSubtestAccounting', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-zlib-brotli-reset.js': `
      require('../common')
      const test = require('node:test')
      const zlib = require('node:zlib')
      test('codec', () => {
        const source = Buffer.from('fixture')
        require('assert').deepStrictEqual(zlib.brotliDecompressSync(zlib.brotliCompressSync(source)), source)
      })
    `,
  })
  const cases = await officialCases(root, catalog)
  const [record] = await executeSuite(new NodeReferenceAdapter(), cases)
  assert.equal(record.status, 'pass')
  assert.equal(record.stdout, '')
  assert.deepEqual(JSON.parse(record.value), { passed: 1, skipped: 0 })
})

// 原生压缩请求使用线程池。必须等到事件循环自然空闲，既能接收压缩结果，也能发现少调用的回调。
test('officialThreadPoolLifecycle', async t => {
  const { root, catalog } = await tree(t, {
    'parallel/test-zlib-from-string.js': `
      const common = require('../common')
      const zlib = require('node:zlib')
      process.once('beforeExit', common.mustCall())
      zlib.gzip('abc', common.mustSucceed(data => {
        require('node:assert').strictEqual(zlib.gunzipSync(data).toString(), 'abc')
      }))
    `,
    'parallel/test-zlib-close-after-write.js': `
      const common = require('../common')
      require('zlib').deflate('abc', common.mustSucceed(undefined, 2))
    `,
  })
  const rows = await executeSuite(new NodeReferenceAdapter(), await officialCases(root, catalog))
  assert.equal(rows.length, 2)
  assert.equal(rows.find(row => row.id.endsWith('from-string.js')).status, 'pass')
  assert.match(rows.find(row => row.id.endsWith('close-after-write.js')).error.message, /Expected 2 calls .* got 1/)
})
