import { Console } from 'node:console'
import assert from 'node:assert/strict'
const output = []
const errors = []
const log = new Console({
  stdout: { write: line => output.push(line) },
  stderr: { write: line => errors.push(line) },
})
const { info } = log
info('%s=%d', 'answer', 42)
log.count('a')
log.count('a')
log.countReset('a')
log.count('a')
log.group('group')
log.log('line')
log.groupEnd()
log.time('work')
log.timeEnd('work')
log.assert(false, 'failed')
assert.deepEqual(output.slice(0, 6), ['answer=42\n', 'a: 1\n', 'a: 2\n', 'a: 1\n', 'group\n', '  line\n'])
assert.match(output[6], /^work: [0-9.]+ms/)
assert.deepEqual(errors, ['Assertion failed: failed\n'])
assert.throws(() => new Console(), { code: 'ERR_CONSOLE_WRITABLE_STREAM' })
'ok'
