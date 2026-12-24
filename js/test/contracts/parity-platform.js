const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const disabled = {
  name: 'Error',
  code: 'ERR_DLOPEN_DISABLED',
  message: 'Cannot load native addon because loading addons is disabled.',
}
assert.equal(process.dlopen.length, 0)
assert.equal(process.execve.length, 1)
assert.equal(crypto.setEngine.length, 2)
assert.equal(require.extensions['.node'].length, 2)
for (const args of [[], [{}], [null, null], [{ exports: {} }, '/missing.node', 1]]) {
  assert.throws(() => process.dlopen(...args), disabled)
}
assert.throws(() => require.extensions['.node']({ exports: {} }, 'ignored.node'), disabled)
assert.throws(() => crypto.setEngine(), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' })
assert.throws(() => crypto.setEngine(42), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'The "id" argument must be of type string. Received type number (42)',
})
assert.throws(() => crypto.setEngine('example', 'text'), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'The "flags" argument must be of type number. Received type string (\'text\')',
})
const engineError = process.platform === 'android' ? 'ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED' : 'ERR_CRYPTO_ENGINE_UNKNOWN'
for (const flags of [null, false, 0, 1, NaN]) {
  assert.throws(() => crypto.setEngine('absent-test-engine', flags), { code: engineError })
}
const warnings = []
const listener = warning => {
  if (warning.message.startsWith('process.execve')) warnings.push(warning.name)
}
process.on('warning', listener)
try {
  for (const args of [[], [null, 0, false], ['unavailable-program', [], {}]]) {
    assert.throws(() => process.execve(...args), {
      code: 'ERR_WORKER_UNSUPPORTED_OPERATION', name: 'TypeError',
      message: 'Calling process.execve is not supported in workers',
    })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepStrictEqual(warnings, ['ExperimentalWarning'])
} finally {
  process.off('warning', listener)
}
'ok'
