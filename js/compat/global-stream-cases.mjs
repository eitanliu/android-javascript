import { webStreamCases } from './review-streams.mjs'

async function textCodecs(require, web, check) {
  const assert = require('node:assert/strict')
  const encoder = new web.TextEncoder()
  const decoder = new web.TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  check(encoder, 'TextEncoder')
  check(decoder, 'TextDecoder')
  assert.equal(encoder.encoding, 'utf-8')
  assert.equal(decoder.encoding, 'utf-8')
  assert.equal(decoder.fatal, true)
  assert.equal(decoder.ignoreBOM, true)
  const buffer = new Uint8Array(4)
  assert.deepEqual(encoder.encodeInto('好问', buffer), { read: 1, written: 3 })
  assert.deepEqual([...buffer], [0xe5, 0xa5, 0xbd, 0])
  const bytes = encoder.encode('\uFEFF好')
  assert.deepEqual([...bytes], [0xef, 0xbb, 0xbf, 0xe5, 0xa5, 0xbd])
  assert.equal(decoder.decode(bytes.subarray(0, 4), { stream: true }), '\uFEFF')
  assert.equal(decoder.decode(bytes.subarray(4)), '好')
  assert.throws(() => decoder.decode(Uint8Array.of(0xff)), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' })
  assert.equal(decoder.decode(encoder.encode('已恢复')), '已恢复')
}

async function checkReceivers(require, web, descriptions) {
  const assert = require('node:assert/strict')
  for (const [name, calls, getters] of descriptions) {
    const prototype = web[name].prototype
    // 普通可读控制器、队列策略和编解码流的非法接收者由引擎直接抛出 TypeError。
    const plain = name === 'ReadableStreamDefaultController' || name.endsWith('QueuingStrategy') ||
      /^(TextEncoder|TextDecoder|Compression|Decompression)Stream$/.test(name)
    const expected = plain
      ? error => error instanceof TypeError && error.code === undefined
      : { name: 'TypeError', code: 'ERR_INVALID_THIS', message: 'Value of "this" must be of type ' + name }
    if (name === 'ReadableStreamBYOBReader') {
      const receiver = Object.create(prototype)
      const options = { get min() { assert.fail('Invalid reader must not access options.min') } }
      await assert.rejects(receiver.read(new Uint8Array(1), options), expected)
    }
    const keys = [...calls.split(' '), ...getters.split(' ')].filter(Boolean)
    if (name === 'ReadableStream') keys.push(Symbol.asyncIterator)
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)
      for (const receiver of [{}, Object.create(prototype)]) {
        const invoke = () => Reflect.apply(descriptor.get ?? descriptor.value, receiver, [])
        if (!name.endsWith('Controller') &&
            ['abort', 'cancel', 'close', 'closed', 'pipeTo', 'read', 'ready', 'write'].includes(key)) {
          await assert.rejects(invoke(), expected)
        } else assert.throws(invoke, expected)
      }
    }
  }
}

async function cancelReaders(require, web) {
  const assert = require('node:assert/strict')
  const reasons = []
  const stream = new web.ReadableStream({ cancel(reason) { reasons.push(reason) } })
  const reader = stream.getReader()
  const pending = reader.read()
  await reader.cancel('finished')
  assert.deepEqual(await pending, { done: true, value: undefined })
  await reader.closed
  reader.releaseLock()
  assert.equal(stream.locked, false)
  await stream.cancel('again')
  assert.deepEqual(reasons, ['finished'])
  const bytes = new web.ReadableStream({ type: 'bytes', cancel(reason) { reasons.push(reason) } })
  const byob = bytes.getReader({ mode: 'byob' })
  const reading = byob.read(new Uint8Array(2))
  await byob.cancel('stopped')
  assert.deepEqual(await reading, { done: true, value: undefined })
  await byob.closed
  byob.releaseLock()
  assert.equal(bytes.locked, false)
  assert.deepEqual(reasons, ['finished', 'stopped'])
}

function build(name, run, descriptions) {
  const types = {}
  for (const [type, calls, getters] of descriptions) {
    const prefix = 'global.' + type + '.prototype'
    for (const key of calls.split(' ').filter(Boolean)) types[prefix + '.' + key] = 'call'
    for (const key of getters.split(' ').filter(Boolean)) types[prefix + '.' + key] = 'getter'
    types[prefix + '[Symbol.for("nodejs.util.inspect.custom")]'] = 'call'
    if (!/^Text(En|De)coderStream$/.test(type)) types[prefix + '[Symbol.toStringTag]'] = 'value'
  }
  if (name === 'readers') {
    types['global.ReadableStream.from'] = 'call'
    types['global.ReadableStream.prototype[Symbol.asyncIterator]'] = 'call'
  }
  const id = 'behavior/global-stream-' + name
  const source = `
    const assert = require('node:assert/strict')
    function check(instance, name) {
      assert.ok(instance instanceof globalThis[name])
      if (name !== 'TextEncoderStream' && name !== 'TextDecoderStream') assert.equal(instance[Symbol.toStringTag], name)
      const text = instance[Symbol.for('nodejs.util.inspect.custom')](2, { colors: false })
      if (name === 'TextEncoder') assert.equal(text, "{ encoding: 'utf-8' }")
      else assert.ok(text.startsWith(name + ' '), text)
    }
    await (${run.toString()})(require, globalThis, check, false)
    await (${checkReceivers.toString()})(require, globalThis, ${JSON.stringify(descriptions)})
    ${name === 'readers' ? 'await (' + cancelReaders.toString() + ')(require, globalThis)' : ''}
    return 'ok'
  `
  return {
    id, filename: id + '.cjs', mode: 'default', category: 'behavior', modules: ['global'],
    apis: Object.keys(types), globalVerificationTypes: types, source,
  }
}

export function globalStreamCases() {
  return [
    ...webStreamCases(build),
    build('text', textCodecs, [
      ['TextEncoder', 'encode encodeInto', 'encoding'],
      ['TextDecoder', 'decode', 'encoding fatal ignoreBOM'],
    ]),
  ]
}
