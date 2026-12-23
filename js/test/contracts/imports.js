import assert from 'node:assert/strict'
import path, { basename as base } from 'path'
import { createRequire } from 'node:module'
import * as events from 'node:events'
import 'node:buffer'
const load = createRequire(import.meta.url)
assert.equal(import.meta.url, 'file:///entry.mjs')
assert.equal(base('/a/b'), 'b')
assert.equal(path, load('path'))
assert.equal(events.EventEmitter, load('events').EventEmitter)
assert.equal((await import('node:path')).default, path)
assert.equal(import.meta.resolve('node:stream'), 'node:stream')
const dynamic = await import('node:timers/promises')
await dynamic.setTimeout(2)
'ok'
