const assert = require('node:assert/strict')
const tls = require('node:tls')
const https = require('node:https')
const crypto = require('node:crypto')
for (const name of ['getTicketKeys', 'setTicketKeys']) {
  assert.equal(Object.hasOwn(https.Server.prototype, name), false)
  assert.equal(https.Server.prototype[name], tls.Server.prototype[name])
  assert.deepStrictEqual(Object.getOwnPropertyDescriptor(tls.Server.prototype, name), {
    value: tls.Server.prototype[name], writable: true, configurable: true, enumerable: true,
  })
}
for (const api of [tls, https]) {
  const initial = crypto.randomBytes(48)
  const service = api.createServer({ ticketKeys: initial })
  assert.equal(service.getTicketKeys.length, 0)
  assert.equal(service.setTicketKeys.length, 1)
  const original = service.getTicketKeys()
  assert.ok(Buffer.isBuffer(original))
  assert.equal(original.length, 48)
  assert.deepStrictEqual(initial, original)
  assert.notEqual(original, service.getTicketKeys())
  initial[0] ^= 1
  assert.deepStrictEqual(service.getTicketKeys(), original)
  initial[0] ^= 1
  const backing = new Uint8Array(56)
  backing.set(crypto.randomBytes(48), 4)
  const snapshot = Buffer.from(backing.subarray(4, 52))
  assert.equal(service.setTicketKeys(new DataView(backing.buffer, 4, 48)), undefined)
  backing.fill(0)
  assert.deepStrictEqual(service.getTicketKeys(), snapshot)
  const copy = service.getTicketKeys()
  copy.fill(0)
  assert.deepStrictEqual(service.getTicketKeys(), snapshot)
  assert.throws(() => service.setTicketKeys('invalid'), {
    code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "buffer" argument must be an instance of Buffer, TypedArray, or DataView. Received type string (\'invalid\')',
  })
  assert.throws(() => service.setTicketKeys(new ArrayBuffer(48)), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => service.setTicketKeys(Buffer.alloc(47)), { code: 'ERR_INTERNAL_ASSERTION' })
  assert.deepStrictEqual(service.getTicketKeys(), snapshot)
  assert.throws(() => api.createServer({ ticketKeys: Buffer.alloc(49) }), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.createServer({ ticketKeys: 'bad' }), {
    code: 'ERR_INVALID_ARG_TYPE',
    message: 'The "options.ticketKeys" property must be an instance of Buffer, TypedArray, or DataView. Received type string (\'bad\')',
  })
  for (const ticketKeys of [false, 0, '', null]) {
    assert.equal(api.createServer({ ticketKeys }).getTicketKeys().length, 48)
  }
  service.setSecureContext({})
  assert.deepStrictEqual(service.getTicketKeys(), original)
  service.setSecureContext({ ticketKeys: snapshot })
  assert.deepStrictEqual(service.getTicketKeys(), snapshot)
  const generated = api.createServer()
  const first = generated.getTicketKeys()
  assert.equal(first.length, 48)
  assert.deepStrictEqual(generated.getTicketKeys(), first)
  generated.setSecureContext({})
  assert.notDeepStrictEqual(generated.getTicketKeys(), first)
}
const preset = crypto.randomBytes(48)
const context = tls.createSecureContext({ ticketKeys: preset })
assert.deepStrictEqual(context.context.getTicketKeys(), preset)
for (const ticketKeys of [false, 0, '', NaN]) {
  assert.throws(() => tls.createSecureContext({ ticketKeys }), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.equal(tls.createSecureContext({ ticketKeys: null }).context.getTicketKeys().length, 48)
assert.throws(() => tls.createSecureContext({ ticketKeys: Buffer.alloc(1) }), { code: 'ERR_INVALID_ARG_VALUE' })
'ok'
