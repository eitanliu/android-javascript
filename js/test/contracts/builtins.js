const assert = require('node:assert/strict')
const api = require('node:module')
const names = [
  'assert', 'buffer', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel',
  'dns', 'events', 'fs', 'http', 'https', 'net', 'os', 'path', 'perf_hooks', 'process',
  'querystring', 'stream', 'stream/consumers', 'stream/promises', 'string_decoder',
  'timers', 'timers/promises', 'tls', 'trace_events', 'url', 'util', 'zlib',
]
for (const name of names) {
  const value = require(name)
  assert.ok(api.isBuiltin(name), name)
  assert.equal(require('node:' + name), value)
  assert.equal((await import('node:' + name)).default, value)
}
assert.equal(names.length, 29)
assert.equal(require('util').isDeepStrictEqual({answer: [42]}, {answer: [42]}), true)
assert.equal(require('util').isDeepStrictEqual([1], [2]), false)
'ok'
