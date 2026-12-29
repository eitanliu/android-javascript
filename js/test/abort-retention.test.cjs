const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { test } = require('node:test')

// 在 Node 子进程里从隔离上下文之外触发回收。不能把 gc 或其他宿主接口暴露给待测脚本。
test('retainObservedAbortSignals', () => {
  const setup = `
    globalThis.controller = new AbortController()
    globalThis.calls = []
    ;(() => {
      const source = controller.signal
      globalThis.leaf = AbortSignal.any([AbortSignal.any([source])])
      const children = Array.from({ length: 4 }, () => AbortSignal.any([source]))
      const listener = () => calls.push('listener')
      children[0].addEventListener('abort', listener)
      children[1].addEventListener('abort', listener)
      children[1].removeEventListener('abort', listener)
      children[2].onabort = () => calls.push('property')
      children[3].onabort = listener
      children[3].onabort = null
      globalThis.refs = children.map(signal => new WeakRef(signal))
    })()
  `
  const probe = `
    const sandbox = require('./sandbox.cjs')
    const alive = 'refs.map(ref => !!ref.deref())'
    const cancel = "controller.abort('done'); [leaf.aborted, leaf.reason, calls]"
    async function collect() {
      for (let i = 0; i < 6; i++) {
        await new Promise(setImmediate)
        gc()
      }
    }
    ;(async () => {
      const run = await sandbox()
      const source = ${JSON.stringify(setup)}
      eval(source)
      await run(source, true)
      await collect()
      const before = [eval(alive), JSON.parse(await run(alive))]
      const during = [eval(cancel), JSON.parse(await run(cancel, true))]
      await collect()
      const after = [eval(alive), JSON.parse(await run(alive))]
      run.close()
      process.stdout.write(JSON.stringify({ before, during, after }))
    })()
  `
  const result = JSON.parse(execFileSync(process.execPath, ['--expose-gc', '-e', probe], { cwd: __dirname }))
  const expected = {
    before: [true, false, true, false],
    during: [true, 'done', ['listener', 'property']],
    after: [false, false, false, false],
  }
  for (const [phase, state] of Object.entries(expected)) assert.deepEqual(result[phase], [state, state])
})
