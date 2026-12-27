import crypto from 'node:crypto'
import { streamAliasCases, streamStaticCase } from './review-streams.mjs'

// 仅作本地互操作测试，认证加密的短输入、密文和标签复用已有 parity-cipher 的公开测试向量。
const cipherArgs = ['aes-128-gcm', '\x10'.repeat(16), '\x11'.repeat(12)]
const constructors = {
  Hash: ['sha256'], Hmac: ['sha256', 'stream-contract'],
  Cipheriv: cipherArgs, Decipheriv: cipherArgs, Sign: ['sha256'], Verify: ['sha256'],
}
const names = Object.keys(constructors)

function scenario(name, routine, input, checks) {
  const id = 'behavior/crypto-' + name
  const verificationTypes = {}
  for (const [type, fields] of Object.entries(checks)) {
    for (const field of fields) verificationTypes['node:crypto.' + field] = type
  }
  const apis = Object.keys(verificationTypes)
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:crypto'], apis, verifiedApis: apis,
    verificationTypes, source: 'return await (' + routine.toString() + ')(require, ' + JSON.stringify(input) + ')',
  }
}

function capabilities(require, constants) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  for (const [key, expected] of Object.entries(constants)) assert.equal(api.constants[key], expected, key)
  assert.ok(api.getHashes().includes('sha256'))
  assert.ok(api.getCiphers().includes('aes-128-gcm'))
  assert.ok(api.getCurves().includes('prime256v1'))
  assert.ok(api.getMacs().includes('hmac'))
  assert.equal(api.getFips(), 0)
  assert.equal(api.fips, api.getFips())
  const heap = api.secureHeapUsed()
  assert.equal(heap.total, 0)
  assert.equal(heap.used, 0)
  assert.equal(heap.min, 2)
  assert.equal(Number.isNaN(heap.utilization), true)
  const text = Buffer.from('stream data')
  const key = Buffer.from('stream-contract')
  const mac = api.createMac('hmac', key, { digest: 'sha256' })
  assert.deepEqual(mac.update(text).final(), api.createHmac('sha256', key).update(text).digest())
  return 'ok'
}

function capabilityCase() {
  // 公开常量逐值核对。平台版本与默认 TLS 套件列表依赖实际提供程序，不能计成相同。
  const platform = ['OPENSSL_VERSION_NUMBER', 'defaultCoreCipherList', 'defaultCipherList']
  const constants = Object.fromEntries(Object.entries(crypto.constants).filter(([key]) => !platform.includes(key)))
  return scenario('capabilities', capabilities, constants, {
    call: ['getHashes', 'getCiphers', 'getCurves', 'getMacs', 'getFips', 'secureHeapUsed', 'createMac', 'createHmac'],
    getter: ['fips'],
    value: ['constants', ...Object.keys(constants).map(k => 'constants.' + k)],
  })
}

async function signing(require) {
  const api = require('node:crypto')
  const assert = require('node:assert/strict')
  const { finished } = require('node:stream/promises')
  // 签名和验证使用会话内临时密钥。只检查类型和相同消息的验证结果，不输出密钥。
  const [publicKey, privateKey] = await new Promise((resolve, reject) => {
    api.generateKeyPair('ec', { namedCurve: 'prime256v1' }, (error, pub, priv) => {
      if (error) reject(error)
      else resolve([pub, priv])
    })
  })
  const imported = api.createPublicKey({ key: publicKey.export({ format: 'jwk' }), format: 'jwk' })
  assert.equal(imported.equals(publicKey), true)
  const signer = api.createSign('sha256')
  assert.ok(signer instanceof api.Sign)
  assert.equal(signer.update('first'), signer)
  signer.end('second')
  await finished(signer)
  const signed = signer.sign(privateKey)
  const verifier = api.createVerify('sha256')
  assert.ok(verifier instanceof api.Verify)
  assert.equal(verifier.update('first'), verifier)
  verifier.end('second')
  await finished(verifier)
  assert.equal(verifier.verify(imported, signed), true)
  return 'ok'
}

async function writable(require, { name, args, duplex }) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  const { once } = require('node:events')
  const Type = api[name]
  const stream = new Type(...args, { highWaterMark: 2 })
  assert.equal(stream.writable, true)
  assert.equal(stream.writableObjectMode, false)
  assert.equal(stream.writableHighWaterMark, 2)
  assert.equal(stream.writableFinished, false)
  assert.equal(stream.writableEnded, false)
  assert.equal(stream.writableNeedDrain, false)
  assert.equal(stream.errored, null)
  assert.equal(stream.closed, false)
  assert.equal(stream.destroyed, false)
  assert.equal(stream.setDefaultEncoding('utf8'), stream)
  const plain = Buffer.concat([Buffer.from('前缀'), Buffer.alloc(29, 37)])
  const encrypted = Buffer.from('f814410f37b075e94ac9996462c8afa18b4c7e0cf36641355dbb73eba38d507e042b3e', 'hex')
  const tag = Buffer.from('6664886ef84db9f61275792c435a2e46', 'hex')
  const input = name === 'Decipheriv' ? encrypted : plain
  const output = []
  if (duplex) {
    assert.equal(stream.readable, true)
    assert.equal(stream.readableDidRead, false)
    assert.equal(stream.readableAborted, false)
    assert.equal(stream.readableEnded, false)
    assert.equal(stream.readableHighWaterMark, 2)
    assert.equal(stream.readableObjectMode, false)
    assert.equal(stream.readableBuffer.length, 0)
    assert.equal(stream.readableFlowing, null)
    assert.equal(stream.readableEncoding, null)
    assert.equal(stream.readableLength, 0)
    if (name === 'Cipheriv' || name === 'Decipheriv') stream.setAAD(Buffer.from('header*'))
    if (name === 'Decipheriv') stream.setAuthTag(tag)
    stream.on('data', bytes => output.push(bytes))
  } else {
    assert.equal(Type[Symbol.hasInstance](stream), true)
    const state = new Type.WritableState({ highWaterMark: 29 }, stream, false)
    assert.equal(state.highWaterMark, 29)
    assert.equal(stream.writableAborted, false)
  }
  const done = once(stream, 'close')
  const ready = once(stream, 'drain')
  stream.cork()
  assert.equal(stream.writableCorked, 1)
  assert.equal(stream.write(input), false)
  assert.equal(stream.writableLength, input.length)
  assert.equal(stream.writableBuffer.length, 1)
  assert.equal(stream.writableNeedDrain, true)
  stream.uncork()
  await ready
  assert.equal(stream.writableCorked, 0)
  assert.equal(stream.writableLength, 0)
  assert.equal(stream.writableNeedDrain, false)
  stream.end()
  await done
  assert.equal(stream.writableFinished, true)
  assert.equal(stream.writableEnded, true)
  assert.equal(stream.destroyed, true)
  assert.equal(stream.closed, true)
  assert.equal(stream.errored, null)
  if (duplex) {
    assert.equal(stream.readableDidRead, true)
    assert.equal(stream.readableEnded, true)
    const result = Buffer.concat(output)
    if (name === 'Cipheriv') {
      assert.deepEqual(result, encrypted)
      assert.deepEqual(stream.getAuthTag(), tag)
    } else if (name === 'Decipheriv') assert.deepEqual(result, plain)
    else {
      const reference = name === 'Hash' ? api.createHash(...args) : api.createHmac(...args)
      assert.deepEqual(result, reference.update(input).digest())
    }
  } else {
    assert.equal(stream.writableAborted, false)
    const sink = new Type(...args)
    const error = once(sink, 'error')
    sink.pipe(new Type.PassThrough())
    assert.equal((await error)[0].code, 'ERR_STREAM_CANNOT_PIPE')
    sink.destroy()
  }

  const aborted = new Type(...args)
  await aborted[Symbol.asyncDispose]()
  assert.equal(aborted.errored.code, 'ABORT_ERR')
  if (duplex) assert.equal(aborted.readableAborted, true)
  else assert.equal(aborted.writableAborted, true)
  const rejected = new Type(...args)
  const failure = once(rejected, 'error')
  const reason = new Error('listener')
  rejected[Symbol.for('nodejs.rejection')](reason, 'sample')
  assert.equal((await failure)[0], reason)
  assert.equal(rejected.destroyed, true)
  const unused = new Type(...args)
  unused.destroy()
  assert.equal(unused.destroyed, true)
  return 'ok'
}

function writableCase(name) {
  const duplex = !['Sign', 'Verify'].includes(name)
  const prefix = name + '.prototype'
  const methods = ['setDefaultEncoding', 'cork', 'write', 'uncork', 'end', 'destroy']
  const getters = [
    'writable', 'writableObjectMode', 'writableHighWaterMark', 'writableFinished', 'writableEnded', 'writableNeedDrain',
    'errored', 'closed', 'destroyed', 'writableLength', 'writableBuffer', 'writableCorked',
  ]
  if (duplex) getters.push('readable', 'readableDidRead', 'readableAborted', 'readableEnded', 'readableHighWaterMark',
    'readableObjectMode', 'readableBuffer', 'readableFlowing', 'readableEncoding', 'readableLength')
  else getters.push('writableAborted')
  return scenario('write-' + name, writable, { name, args: constructors[name], duplex }, {
    constructor: duplex ? [name] : [name, name + '.WritableState'],
    call: [
      ...methods.map(k => prefix + '.' + k), prefix + '[Symbol.asyncDispose]', prefix + '[Symbol.for("nodejs.rejection")]',
      ...(duplex ? [] : [name + '[Symbol.hasInstance]']),
    ],
    getter: getters.map(k => prefix + '.' + k),
    error: duplex ? [] : [prefix + '.pipe'],
  })
}

export function cryptoReviewCases() {
  return [
    ...streamAliasCases('node:crypto', names, constructors),
    streamStaticCase('node:crypto', names),
    ...names.map(writableCase),
    capabilityCase(),
    scenario('signatures', signing, {}, {
      call: ['generateKeyPair', 'createPublicKey', 'createSign', 'createVerify', 'Sign.prototype.update',
        'Sign.prototype.sign', 'Verify.prototype.update', 'Verify.prototype.verify', 'KeyObject.prototype.equals'],
    }),
  ]
}
