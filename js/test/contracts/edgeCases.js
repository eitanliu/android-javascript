import assert from 'node:assert/strict'
import EventEmitter, { once, on } from 'node:events'
import { scheduler } from 'node:timers/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { isAscii, isUtf8 } from 'node:buffer'
const source = new EventEmitter()
const iterator = on(source, 'item', { close: ['end'] })
source.emit('item', 19)
source.emit('item', 23)
source.emit('end')
let total = 0
for await (const [n] of iterator) total += n
assert.equal(total, 42)
assert.equal(source.listenerCount('item'), 0)
assert.throws(() => source.emit('error', 'boom'), { code: 'ERR_UNHANDLED_ERROR' })
const stopped = AbortSignal.abort(new Error('stop'))
await assert.rejects(once(source, 'ready', { signal: stopped }), { code: 'ABORT_ERR' })
await assert.rejects(scheduler.wait(10, { signal: stopped }), { code: 'ABORT_ERR' })
assert.throws(() => stopped.throwIfAborted(), /stop/)
assert.equal(isAscii(Buffer.from('abc')), true)
assert.equal(isUtf8(new Uint8Array([0xc3])), false)
assert.equal(isUtf8(Buffer.from('中文')), true)
assert.equal(require('path').format({ name: 'demo', ext: 'js' }), 'demo.js')
assert.throws(() => pathToFileURL(1), { code: 'ERR_INVALID_ARG_TYPE' })
assert.throws(() => fileURLToPath('https://example.org'), { code: 'ERR_INVALID_URL_SCHEME' })
const query = require('node:querystring')
assert.equal(query.unescapeBuffer('a+b', true).toString(), 'a b')
assert.equal(query.parse('test=%E0%A4%A').test, '�%A')
assert.equal(query.parse('a=%20', ';', '=', { decodeURIComponent: value => value }).a, '%20')
'ok'
