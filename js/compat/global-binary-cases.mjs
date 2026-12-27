import { bufferSamples, checkBufferOperations, checkBytes, checkEncodings, checkNumbers } from './review-text.mjs'

function allocations(require, { Buffer }) {
  const assert = require('node:assert/strict')
  assert.equal(Buffer.poolSize, 65536)
  const Species = Buffer[Symbol.species]
  assert.equal(Species.name, 'FastBuffer')
  assert.ok(Buffer.isBuffer(new Species(2)))
  const data = Buffer.from('a💡')
  assert.deepEqual([...data], [97, 240, 159, 146, 161])
  assert.equal(Buffer.byteLength('a💡'), 5)
  assert.equal(Buffer.stringLength(data), 3)
  assert.ok(Buffer.isEncoding('base64url'))
  assert.equal(Buffer.isEncoding('invalid'), false)
  assert.equal(Buffer.isBuffer(new Uint8Array(2)), false)
  for (const name of ['alloc', 'allocUnsafe', 'allocUnsafeSlow']) {
    const bytes = Buffer[name](3)
    assert.ok(Buffer.isBuffer(bytes))
    assert.equal(bytes.length, 3)
    assert.equal(bytes.fill('ab').toString(), 'aba')
    assert.throws(() => Buffer[name](-1), { code: 'ERR_OUT_OF_RANGE' })
  }
  const bytes = Uint8Array.of(41, 42, 43, 44)
  const copy = Buffer.copyBytesFrom(new Uint16Array(bytes.buffer), 1, 1)
  bytes.fill(0)
  assert.deepEqual([...copy], [43, 44])
  assert.equal(Buffer.compare(copy, Uint8Array.of(43, 45)), -1)
  const letters = Buffer.of(65, 66, 65)
  assert.deepEqual([...Buffer.concat([copy, letters])], [43, 44, 65, 66, 65])
  assert.equal(letters.includes('BA'), true)
  assert.equal(letters.indexOf(65), 0)
  assert.equal(letters.lastIndexOf(65), 2)
  const tail = letters.slice(-2)
  const view = letters.subarray(1)
  assert.equal(tail.toLocaleString(), 'BA')
  assert.equal(view.fill(67, 0, 1), view)
  assert.equal(tail.toString(), 'CA')
  assert.deepEqual([...letters], [65, 67, 65])
  return 'ok'
}

async function timers(require, globals) {
  const assert = require('node:assert/strict')
  const custom = Symbol.for('nodejs.util.promisify.custom')
  for (const name of ['setImmediate', 'setTimeout']) {
    const schedule = globals[name][custom]
    const args = name === 'setImmediate' ? [] : [1]
    const value = { name }
    assert.equal(await schedule(...args, value), value)
    const options = { signal: globals.AbortSignal.abort(value) }
    await assert.rejects(schedule(...args, value, options), error => error.code === 'ABORT_ERR' && error.cause === value)
  }
  return 'ok'
}

function members(root, operation, names) {
  return Object.fromEntries(names.map(name => [
    'global.' + root + (name.startsWith('[') ? '' : '.') + name, operation,
  ]))
}

// 只复用断言和输入，每个脚本显式从被测会话的全局对象读取构造器或函数。
function sample(name, check, types, ...args) {
  const id = 'behavior/global-binary-' + name
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['global'],
    apis: Object.keys(types), globalVerificationTypes: types,
    source: 'return await (' + check.toString() + ')(require, ...' + JSON.stringify(args) + ', globalThis)',
  }
}

export function globalBinaryCases() {
  const { integers, wide, encodings } = bufferSamples()
  const inspect = '[Symbol.for("nodejs.util.inspect.custom")]'
  const custom = '[Symbol.for("nodejs.util.promisify.custom")]'
  return [
    sample('allocations', allocations, {
      ...members('Buffer', 'value', ['poolSize']),
      ...members('Buffer', 'getter', ['[Symbol.species]']),
      ...members('Buffer', 'call', ['alloc', 'allocUnsafe', 'allocUnsafeSlow', 'byteLength', 'compare', 'concat',
        'copyBytesFrom', 'from', 'isBuffer', 'isEncoding', 'of', 'stringLength']),
      ...members('Buffer.prototype', 'call', ['fill', 'includes', 'indexOf', 'lastIndexOf', 'slice', 'subarray',
        'toLocaleString', 'toString']),
    }),
    sample('operations', checkBufferOperations, {
      ...members('Buffer.prototype', 'getter', ['offset', 'parent']),
      ...members('Buffer.prototype', 'call', [inspect, 'copy', 'compare', 'write', 'equals', 'inspect',
        'toJSON', 'swap16', 'swap32', 'swap64']),
    }),
    ...[integers, wide].map((suffixes, index) => sample(index ? 'bigint-float' : 'integers', checkNumbers,
      members('Buffer.prototype', 'call', suffixes.flatMap(name => ['read' + name, 'write' + name])), suffixes)),
    sample('encodings', checkEncodings,
      members('Buffer.prototype', 'call', encodings.flatMap(([name]) => [name + 'Slice', name + 'Write'])), encodings),
    ...['Blob', 'File'].map(name => sample(name.toLowerCase(), checkBytes, {
      ...members(name + '.prototype', 'value', ['[Symbol.toStringTag]']),
      ...members(name + '.prototype', 'getter', name === 'File' ? ['type', 'size', 'name', 'lastModified'] : ['type', 'size']),
      ...members(name + '.prototype', 'call', [inspect, 'slice', 'arrayBuffer', 'text', 'bytes', 'stream', 'textStream']),
    }, name)),
    sample('timers', timers, {
      ...members('setImmediate', 'getter', [custom]),
      ...members('setTimeout', 'getter', [custom]),
    }),
  ]
}
