const assert = require('node:assert/strict')
const util = require('node:util')
assert.equal(util.format('100%%'), '100%%')
assert.equal(util.format('%s %%', 'test'), 'test %')
const mime = new util.MIMEType('Text/HTML; CHARSET=utf-8; msg="a b"')
assert.ok(mime.params instanceof util.MIMEParams)
assert.equal(mime.essence, 'text/html')
assert.equal(mime.params.get('absent'), null)
assert.equal(mime.params.toString(), 'charset=utf-8;msg="a b"')
assert.equal(util.MIMEType.parse('invalid'), null)
assert.equal(util.isPartialDeepStrictEqual(new Set([{ a: 1, b: 2 }]), new Set([{ a: 1 }])), true)
assert.equal(util.toUSVString('x\ud800'), 'x�')
assert.equal(util.formatWithOptions({}, '%i:%f', 3.5, '4.2px'), '3:4.2')
assert.equal(util.styleText('red', 'x', { validateStream: false }), '\x1b[31mx\x1b[39m')
assert.deepStrictEqual(util.diff('abcd', 'aed'), [[0, 'a'], [1, 'b'], [1, 'c'], [-1, 'e'], [0, 'd']])
assert.deepStrictEqual(util.parseEnv('X=a\nB=\nexport C="text"\nD=4 # abc'), { X: 'a', B: '', C: 'text', D: '4' })
const parsed = util.parseArgs({
  args: ['-v', '--port=80', 'hello'],
  options: { verbose: { short: 'v', type: 'boolean' }, port: { type: 'string' } },
  allowPositionals: true,
})
assert.equal(parsed.values.verbose, true)
assert.equal(parsed.values.port, '80')
assert.deepStrictEqual(parsed.positionals, ['hello'])
assert.equal(util.getSystemErrorName(-2), 'ENOENT')
assert.equal(util.convertProcessSignalToExitCode('SIGTERM'), 143)
const debounced = util.debounce(n => n * 2, 100)
const waiting = [debounced(1), debounced(2)]
assert.equal(debounced.pendingCount, 2)
debounced.flush()
assert.deepStrictEqual(await Promise.all(waiting), [4, 4])
const limited = util.throttle(n => n, 1, 5)
assert.deepStrictEqual(await Promise.all([limited(1), limited(2)]), [1, 2])
'ok'
