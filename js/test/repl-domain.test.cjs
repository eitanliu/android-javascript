const assert = require('node:assert/strict')
const test = require('node:test')
const sandbox = require('./sandbox.cjs')

// 只有实际加载 REPL 才激活域。已有异常捕获器时加载失败，移除后能用默认隔离求值器重新创建实例。
test('replLoadsDomainOnlyWhenOpening', async t => {
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run(`
    const assert = require('node:assert/strict')
    const events = require('node:events')
    const { PassThrough } = require('node:stream')
    const input = new PassThrough()
    const output = new PassThrough()
    const options = { input, output, terminal: false }
    const before = input.eventNames()
    assert.equal(events.usingDomains, false)
    process.setUncaughtExceptionCaptureCallback(() => {})
    try {
      assert.throws(() => require('node:repl'), { code: 'ERR_DOMAIN_CALLBACK_NOT_AVAILABLE' })
      assert.deepEqual(input.eventNames(), before)
      assert.equal(events.usingDomains, false)
    } finally {
      process.setUncaughtExceptionCaptureCallback(null)
    }
    const repl = require('node:repl')
    assert.equal(events.usingDomains, true)
    const server = repl.start(options)
    try {
      assert.ok(server.eval.domain instanceof require('node:domain').Domain)
      assert.ok(require('node:vm').isContext(server.context))
      assert.notEqual(server.context, globalThis)
    } finally {
      server.close()
    }
    return 'ok'
  `, true), 'ok')
})

// 在已有域内调用自定义求值器，指定的域只在求值期间生效。
test('replUsesSuppliedDomainAndRestoresTheCaller', async t => {
  const run = await sandbox()
  t.after(run.close)
  assert.equal(await run(`
    const assert = require('node:assert/strict')
    const repl = require('node:repl')
    const { PassThrough } = require('node:stream')
    const { create } = require('node:domain')
    const outer = create()
    const evaluation = create()
    const server = new repl.REPLServer({
      input: new PassThrough(), output: new PassThrough(), terminal: false, domain: evaluation,
      eval(source, context, file, done) {
        assert.equal(process.domain, evaluation)
        done(null, source)
      },
    })
    try {
      assert.equal(server.eval.domain, evaluation)
      let result
      outer.run(() => {
        server.eval('local', server.context, 'sample.cjs', (error, value) => {
          assert.equal(process.domain, evaluation)
          result = value
        })
        assert.equal(process.domain, outer)
      })
      assert.equal(result, 'local')
      assert.equal(process.domain, undefined)
    } finally {
      server.close()
    }
    return 'ok'
  `, true), 'ok')
})
