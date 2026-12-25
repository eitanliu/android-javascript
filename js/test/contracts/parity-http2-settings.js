const assert = require('node:assert/strict')
const h2 = require('node:http2')
const { constants, getDefaultSettings, getPackedSettings, getUnpackedSettings } = h2
assert.equal(require('http2'), h2)
assert.equal((await import('node:http2')).sensitiveHeaders, h2.sensitiveHeaders)
assert.equal(h2.sensitiveHeaders.description, 'sensitiveHeaders')
assert.equal(constants.HTTP2_HEADER_CONTENT_TYPE, 'content-type')
assert.equal(constants.NGHTTP2_SETTINGS_MAX_FRAME_SIZE, 5)
assert.equal(Object.getOwnPropertyDescriptor(constants, 'NGHTTP2_HCAT_REQUEST').enumerable, false)
assert.equal(Object.getOwnPropertyDescriptor(constants, 'NGHTTP2_SETTINGS_ENABLE_PUSH').writable, false)
const defaults = getDefaultSettings()
assert.equal(Object.getPrototypeOf(defaults), null)
defaults.initialWindowSize = 1
assert.equal(getDefaultSettings().initialWindowSize, 65535)

// 重复帧按最后一项取值，保留未知设置。解码使用视图自身的偏移和长度。
const frame = getPackedSettings({ maxConcurrentStreams: 12, customSettings: { 99: 42 }, enablePush: false })
assert.equal(frame.toString('hex'), '00020000000000030000000c00630000002a')
const payload = Buffer.concat([Buffer.of(0), frame, getPackedSettings({ maxConcurrentStreams: 42 }), Buffer.of(1)])
assert.deepEqual(getUnpackedSettings(payload.subarray(1, -1), { validate: true }), {
  enablePush: false, maxConcurrentStreams: 42, customSettings: { 99: 42 },
})
assert.equal(getUnpackedSettings(Uint16Array.of(0, 2, 0, 0, 0, 2)).enablePush, true)
assert.equal(getUnpackedSettings(Buffer.from('0005ffffffff', 'hex')).maxFrameSize, 0xffffffff)
assert.throws(() => getUnpackedSettings(Buffer.from('0005ffffffff', 'hex'), { validate: true }), {
  code: 'ERR_HTTP2_INVALID_SETTING_VALUE', actual: 0xffffffff, min: 16384, max: 0xffffff,
})
assert.throws(() => getPackedSettings({ enablePush: 0 }), { code: 'ERR_HTTP2_INVALID_SETTING_VALUE', actual: 0 })
assert.throws(() => getPackedSettings(null), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => getUnpackedSettings(Buffer.alloc(5)), { code: 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH' })
'ok'
