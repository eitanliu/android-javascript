import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { request } from '../test/audit/rsa-fixture.cjs'
import { streamAliasCases, streamStaticCase } from './review-streams.mjs'

// 仅作本地互操作测试，认证加密的短输入、密文和标签复用已有 parity-cipher 的公开测试向量。
const cipherArgs = ['aes-128-gcm', '\x10'.repeat(16), '\x11'.repeat(12)]
const constructors = {
  Hash: ['sha256'], Hmac: ['sha256', 'stream-contract'],
  Cipheriv: cipherArgs, Decipheriv: cipherArgs, Sign: ['sha256'], Verify: ['sha256'],
}
const names = Object.keys(constructors)

function scenario(name, routine, input, checks, sourceVerificationTypes) {
  const id = 'behavior/crypto-' + name
  const verificationTypes = {}
  for (const [type, fields] of Object.entries(checks)) {
    for (const field of fields) verificationTypes['node:crypto.' + field] = type
  }
  const verifiedApis = Object.keys(verificationTypes)
  const apis = sourceVerificationTypes ? [...verifiedApis, ...Object.keys(sourceVerificationTypes)] : verifiedApis
  return {
    id, filename: id + '.cjs', category: 'behavior', modules: ['node:crypto'], apis, verifiedApis,
    ...(sourceVerificationTypes && { sourceVerificationTypes }),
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
  // 只读取标准命名组的公开参数，不生成交换密钥或执行共享秘密计算。
  const group = api.createDiffieHellmanGroup('modp14')
  assert.ok(group instanceof api.DiffieHellmanGroup)
  const explicit = api.createDiffieHellman(group.getPrime(), group.getGenerator())
  assert.ok(explicit instanceof api.DiffieHellman)
  for (const instance of [group, explicit]) {
    assert.equal(Object.hasOwn(instance, 'verifyError'), true)
    assert.equal(instance.verifyError, 0)
  }
  assert.deepEqual(group.getGenerator(), api.getDiffieHellman('modp14').getGenerator())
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
    call: ['getHashes', 'getCiphers', 'getCurves', 'createDiffieHellmanGroup', 'getMacs', 'getFips',
      'secureHeapUsed', 'createMac', 'createHmac'],
    getter: ['fips'],
    value: ['constants', ...Object.keys(constants).map(k => 'constants.' + k)],
  }, {
    'node:crypto.DiffieHellman.prototype.verifyError': 'value',
    'node:crypto.DiffieHellmanGroup.prototype.verifyError': 'value',
  })
}

// 接收者只通过公开工厂取得。使用同一份固定本地数据比较已有 HMAC 接口和转换流的结果。
async function macLifecycle(require) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  const { once } = require('node:events')
  const { Transform } = require('node:stream')
  const key = Buffer.from('local-contract')
  const options = { digest: 'sha256' }
  const expected = api.createHmac('sha256', key).update('example').digest()
  const mac = api.createMac('HMAC', api.createSecretKey(key), options)
  assert.equal(mac.constructor.name, 'Mac')
  assert.equal(mac.constructor.length, 3)
  assert.ok(mac instanceof Transform)
  assert.equal(mac instanceof api.Hmac, false)
  assert.equal(typeof mac.digest, 'undefined')
  assert.equal(mac.update('exam'), mac)
  const view = Buffer.from('-ple-')
  assert.equal(mac.update(new DataView(view.buffer, view.byteOffset + 1, 3)), mac)
  assert.throws(() => mac.final('bad-format'), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.equal(mac.final('hex'), expected.toString('hex'))
  for (const fn of [() => mac.update(''), () => mac.final()]) {
    assert.throws(fn, { name: 'Error', code: 'ERR_CRYPTO_MAC_FINALIZED', message: 'MAC already finalized' })
  }
  const stream = api.createMac('hmac', key, options)
  const output = []
  stream.on('data', part => output.push(part))
  const ended = once(stream, 'end')
  stream.write('exam')
  stream.end(Buffer.from('ple'))
  await ended
  assert.deepEqual(Buffer.concat(output), expected)
  assert.throws(() => stream.final(), { code: 'ERR_CRYPTO_MAC_FINALIZED' })
  const empty = api.createMac('hmac', key, options)
  assert.throws(() => empty.update(new ArrayBuffer(2)), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => empty.update('f', 'hex'), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.createMac('hmac', 'key', options), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.createMac('hmac', key), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.createMac('hmac', key, { digest: 3 }), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.createMac('hmac', key, { ...options, outputLength: -1 }), { code: 'ERR_OUT_OF_RANGE' })
  assert.throws(() => api.createMac('hmac', key, { ...options, iv: key }), { code: 'ERR_INVALID_ARG_VALUE' })
  assert.throws(() => api.createMac('not-a-mac', key), { code: 'ERR_CRYPTO_INVALID_MAC' })
  return 'ok'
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
  assert.equal(imported.asymmetricKeyType, 'ec')
  assert.equal(imported.asymmetricKeyDetails.namedCurve, 'prime256v1')
  assert.equal(imported.equals(publicKey), true)
  const local = api.createPrivateKey({ key: privateKey.export({ format: 'jwk' }), format: 'jwk' })
  assert.ok(local.equals(privateKey))
  const unrelated = new api.X509Certificate(require('node:tls').rootCertificates[0])
  assert.equal(unrelated.checkPrivateKey(local), false)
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
  if (duplex) assert.equal('allowHalfOpen' in stream, false)
  assert.equal(stream.writable, true)
  if (duplex) {
    // LazyTransform 首次初始化读写状态后才有半关闭字段。两个历史类型字段并不在该实例上。
    assert.equal(stream.allowHalfOpen, true)
    assert.equal('asIndexedPairs' in stream, false)
    assert.equal('writableAborted' in stream, false)
  } else assert.equal('compose' in stream, false)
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
  }, duplex ? {
    ['node:crypto.' + prefix + '.allowHalfOpen']: 'value',
    ['node:crypto.' + prefix + '.asIndexedPairs']: 'absent',
    ['node:crypto.' + prefix + '.writableAborted']: 'absent',
  } : { ['node:crypto.' + prefix + '.compose']: 'absent' })
}

// 独立仪器测试与历史报告不计入本批。这里按原文交付已有契约，报告仍以两端实际执行结果为准。
const contractChecks = {
  'parity-crypto': ['argon2', 'argon2Sync', 'hkdfSync', 'diffieHellman'],
  'parity-kem': ['encapsulate', 'decapsulate'],
  'parity-subtle': [
    'hkdfSync', 'pbkdf2Sync', 'subtle.deriveKey', 'subtle.deriveBits',
    'subtle.encapsulateBits', 'subtle.decapsulateBits', 'subtle.encapsulateKey', 'subtle.decapsulateKey',
  ],
  // 原契约先确认 FIPS 未启用，再请求维持关闭，不说明能启用 FIPS。
  'parity-dh': ['setFips'],
  // 只验证本端属性与 tls.DEFAULT_CIPHERS 的关系，不能说明两端套件列表一致。
  'parity-namespaces': ['constants.defaultCipherList'],
}

function contractSource(name) {
  return readFileSync(new URL('../test/contracts/' + name + '.js', import.meta.url), 'utf8') + "\nreturn 'ok'"
}

// 复用 parity-crypto.js 和 crypto.js 的公开短输入及已知答案，回调顺序、类型与内容分别核对。
async function callbackForms(require) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  async function call(method, ...args) {
    let returned = false
    const result = await new Promise((resolve, reject) => {
      const pending = api[method](...args, (error, value) => {
        if (!returned) reject(Error('Unexpected synchronous callback: ' + method))
        else if (error) reject(error)
        else resolve(value)
      })
      assert.equal(pending, undefined)
      returned = true
    })
    return result
  }
  const hkdf = await call('hkdf', 'sha256', 'secret', 'salt', 'info', 24)
  assert.ok(hkdf instanceof ArrayBuffer)
  assert.equal(Buffer.from(hkdf).toString('hex'), 'f6d2fcc47cb939deafe3853a1e641a27e6924aff7a63d09c')
  const pbkdf2 = await call('pbkdf2', 'p', 's', 10, 16, 'sha256')
  assert.equal(Buffer.isBuffer(pbkdf2), true)
  assert.equal(pbkdf2.toString('hex'), '1d6f1f7051b420b93e23f010e486cfea')
  return 'ok'
}

export function attachCryptoEvidence(cases) {
  for (const test of cases) {
    const name = test.id.slice('behavior/'.length)
    if (!test.id.startsWith('behavior/') || !Object.hasOwn(contractChecks, name)) continue
    if (test.source !== contractSource(name)) throw Error('Unexpected contract source: ' + test.id)
    const ids = contractChecks[name].map(key => 'node:crypto.' + key)
    test.modules = [...new Set([...(test.modules ?? []), 'node:crypto'])]
    test.apis = [...new Set([...(test.apis ?? []), ...ids])]
    test.verifiedApis = [...new Set([...(test.verifiedApis ?? []), ...ids])]
    test.verificationTypes = { ...test.verificationTypes }
    for (const id of ids) test.verificationTypes[id] = id.endsWith('.defaultCipherList') ? 'value' : 'call'
    if (name === 'parity-dh' || name === 'parity-namespaces') {
      test.verifiedBranches = {
        ...test.verifiedBranches,
        [ids[0]]: name === 'parity-dh' ? 'setFips(false) while disabled' : 'matches local tls.DEFAULT_CIPHERS',
      }
    }
  }
  return cases
}

export function cryptoReviewCases(sourceDir) {
  const contracts = Object.keys(contractChecks).map(name => ({
    id: 'behavior/' + name, filename: 'behavior/' + name + '.js', category: 'behavior', source: contractSource(name),
  }))
  return [
    ...attachCryptoEvidence(contracts),
    scenario('callback-forms', callbackForms, {}, { call: ['hkdf', 'pbkdf2'] }),
    {
      ...scenario('rsa-exchange', rsaExchange, {}, {
        call: ['parsePKCS12', 'privateDecrypt', 'publicEncrypt', 'privateEncrypt', 'publicDecrypt'],
      }),
      mode: 'certificate-exchange',
    },
    ...streamAliasCases('node:crypto', names, constructors),
    streamStaticCase('node:crypto', names),
    ...names.map(writableCase),
    ...['Hash', 'Hmac', 'Cipheriv', 'Decipheriv'].map(transformCase),
    scenario('web-writers', webWriters, {}, {
      call: ['Sign.fromWeb', 'Sign.toWeb', 'Verify.fromWeb', 'Verify.toWeb'],
    }),
    capabilityCase(),
    scenario('mac-lifecycle', macLifecycle, {}, { call: ['createMac', 'createHmac', 'createSecretKey'] }, {
      'node:crypto.Mac': 'factory',
      'node:crypto.Mac.prototype.update': 'call',
      'node:crypto.Mac.prototype.final': 'call',
    }),
    scenario('signatures', signing, {}, {
      call: ['generateKeyPair', 'createPublicKey', 'createPrivateKey', 'X509Certificate.prototype.checkPrivateKey',
        'createSign', 'createVerify', 'Sign.prototype.update',
        'Sign.prototype.sign', 'Verify.prototype.update', 'Verify.prototype.verify', 'KeyObject.prototype.equals'],
    }, {
      'node:crypto.KeyObject.prototype.export': 'call',
      'node:crypto.KeyObject.prototype.asymmetricKeyType': 'value',
      'node:crypto.KeyObject.prototype.asymmetricKeyDetails': 'value',
    }),
    scenario('random-sources', randomSources, {}, {
      call: ['randomBytes', 'pseudoRandomBytes', 'prng', 'rng', 'randomInt', 'randomUUID', 'generatePrime',
        'webcrypto.getRandomValues', 'webcrypto.randomUUID'],
      getter: ['webcrypto.subtle'],
      value: ['webcrypto[Symbol.toStringTag]', 'subtle[Symbol.toStringTag]'],
    }),
    scenario('key-interop', keyInterop, {}, {
      call: ['Hash.prototype.copy', 'createSecretKey', 'KeyObject.from', 'KeyObject.prototype.toCryptoKey',
        'KeyObject.prototype.equals', 'generateKey', 'generateKeySync', 'subtle.encrypt', 'subtle.decrypt',
        'subtle.sign', 'subtle.verify', 'subtle.digest', 'subtle.generateKey', 'subtle.getPublicKey',
        'subtle.importKey', 'subtle.exportKey', 'subtle.wrapKey', 'subtle.unwrapKey'],
      getter: ['KeyObject.prototype.type'],
      value: ['KeyObject.prototype[Symbol.toStringTag]'],
      error: ['KeyObject'],
    }, {
      'node:crypto.KeyObject.prototype.symmetricKeySize': 'value',
    }),
    x509Case(),
    ...(sourceDir ? [publicRequestCase(sourceDir)] : []),
  ]
}

// 两端只传输同一段测试程序。输入在各自的测试进程内生成，返回的密文也由各自宿主验证。
function rsaExchange(require) {
  const exchange = require('./exchange.cjs')
  return exchange(require, require('./input.json')).output
}

// 逐一构造真实变换流，每个读取操作从新的实例开始。加解密使用同一个公开已知答案样本。
async function transforms(require, { name, args }) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  const { once } = require('node:events')
  const Type = api[name]
  const plain = Buffer.concat([Buffer.from('前缀'), Buffer.alloc(29, 37)])
  const encrypted = Buffer.from('f814410f37b075e94ac9996462c8afa18b4c7e0cf36641355dbb73eba38d507e042b3e', 'hex')
  const tag = Buffer.from('6664886ef84db9f61275792c435a2e46', 'hex')
  const input = name === 'Decipheriv' ? encrypted : plain
  const expected = name === 'Cipheriv' ? encrypted : name === 'Decipheriv' ? plain
    : name === 'Hash' ? api.createHash(...args).update(input).digest() : api.createHmac(...args).update(input).digest()
  function create() {
    const stream = new Type(...args)
    if (name === 'Cipheriv' || name === 'Decipheriv') stream.setAAD(Buffer.from('header*'))
    if (name === 'Decipheriv') stream.setAuthTag(tag)
    return stream
  }
  const source = () => create().end(input)
  async function collect(values) {
    const out = []
    for await (const value of values) out.push(value)
    return Buffer.concat(out)
  }
  assert.deepEqual(await collect(source()[Symbol.asyncIterator]()), expected)
  assert.deepEqual(await collect(source().iterator()), expected)
  assert.deepEqual(Buffer.concat(await source().toArray()), expected)
  assert.deepEqual(await collect(source().filter(chunk => chunk.length > 0)), expected)
  assert.deepEqual(await collect(source().map(bytes => Buffer.from(bytes))), expected)
  assert.deepEqual(await collect(source().flatMap(bytes => [bytes.subarray(0, 1), bytes.subarray(1)])), expected)
  const first = await collect(source().take(1))
  assert.ok(first.length > 0)
  assert.deepEqual(first, expected.subarray(0, first.length))
  const rest = await collect(source().drop(1))
  assert.ok(rest.length < expected.length)
  assert.deepEqual(rest, expected.subarray(expected.length - rest.length))
  assert.equal(await source().every(chunk => Buffer.isBuffer(chunk)), true)
  assert.equal(await source().some(chunk => chunk.length > 0), true)
  const found = await source().find(chunk => chunk.length > 0)
  assert.deepEqual(found, expected.subarray(0, found.length))
  const parts = []
  await source().forEach(chunk => parts.push(chunk))
  assert.deepEqual(Buffer.concat(parts), expected)
  assert.equal(await source().reduce((total, chunk) => total + chunk.length, 0), expected.length)
  const wrapped = Type.fromWeb(Type.toWeb(create()))
  const received = wrapped.toArray()
  wrapped.end(input)
  assert.deepEqual(Buffer.concat(await received), expected)
  assert.deepEqual(await Type.from([input]).toArray(), [input])

  const stream = create()
  const state = new Type.ReadableState({ highWaterMark: 21 }, stream, true)
  assert.equal(state.highWaterMark, 21)
  assert.throws(() => stream[Symbol.for('Stream.toAsyncStreamable')](), { code: 'ERR_STREAM_ITER_MISSING_FLAG' })
  assert.equal(stream.pause(), stream)
  assert.equal(stream.isPaused(), true)
  assert.equal(stream.setEncoding('utf8'), stream)
  assert.equal(stream.push(Buffer.from('bc')), true)
  assert.equal(stream.unshift('a'), true)
  assert.equal(stream.read(3), 'abc')
  assert.equal(stream.resume(), stream)
  assert.equal(stream.isPaused(), false)
  stream.destroy()

  const original = create()
  const removed = new Type.PassThrough()
  assert.equal(original.pipe(removed), removed)
  assert.equal(original.unpipe(removed), original)
  const sink = new Type.PassThrough()
  const ready = sink.toArray()
  original.pipe(sink)
  original.end(input)
  assert.deepEqual(Buffer.concat(await ready), expected)
  assert.equal(removed.readableLength, 0)
  removed.destroy()

  for (const mode of ['static', 'instance']) {
    const legacy = new Type.PassThrough()
    const target = mode === 'static' ? Type.wrap(legacy) : create().wrap(legacy)
    legacy.write('sample')
    assert.equal(target.read().toString(), 'sample')
    const closed = once(target, 'close')
    legacy.end()
    target.destroy()
    await closed
  }
  return 'ok'
}

function transformCase(name) {
  const prefix = name + '.prototype'
  return scenario('read-' + name, transforms, { name, args: constructors[name] }, {
    constructor: [name + '.ReadableState'],
    call: [
      ...['from', 'fromWeb', 'toWeb', 'wrap'].map(k => name + '.' + k),
      ...['iterator', 'toArray', 'filter', 'map', 'flatMap', 'take', 'drop', 'every', 'some', 'find', 'forEach', 'reduce',
        'pause', 'isPaused', 'setEncoding', 'push', 'unshift', 'read', 'resume', 'pipe', 'unpipe', 'wrap']
        .map(k => prefix + '.' + k),
      prefix + '[Symbol.asyncIterator]',
    ],
    error: [prefix + '[Symbol.for("Stream.toAsyncStreamable")]'],
  })
}

async function webWriters(require) {
  const assert = require('node:assert/strict')
  const api = require('node:crypto')
  const { finished } = require('node:stream/promises')
  for (const name of ['Sign', 'Verify']) {
    const Type = api[name]
    const destination = new Type('sha256')
    const bridge = Type.fromWeb(Type.toWeb(destination))
    const done = Promise.all([finished(bridge), finished(destination)])
    bridge.end(Buffer.from('payload'))
    await done
    assert.equal(destination.writableFinished, true)
  }
  return 'ok'
}

// 只检查随机接口的公开返回类型、边界和回调，不输出随机字节。
async function randomSources(require) {
  const api = require('node:crypto')
  const assert = require('node:assert/strict')
  for (const name of ['randomBytes', 'pseudoRandomBytes', 'prng', 'rng']) {
    const bytes = api[name](9)
    assert.equal(Buffer.isBuffer(bytes), true)
    assert.equal(bytes.length, 9)
  }
  assert.equal(api.randomInt(7, 8), 7)
  const value = await new Promise((resolve, reject) => {
    api.randomInt(1, (error, number) => error ? reject(error) : resolve(number))
  })
  assert.equal(value, 0)
  const candidate = await new Promise((resolve, reject) => {
    api.generatePrime(32, (error, data) => error ? reject(error) : resolve(data))
  })
  assert.equal(candidate.byteLength, 4)
  assert.equal(api.checkPrimeSync(candidate), true)
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  assert.match(api.randomUUID(), uuid)
  const web = api.webcrypto
  assert.equal(web.subtle, api.subtle)
  assert.equal(web[Symbol.toStringTag], 'Crypto')
  assert.equal(api.subtle[Symbol.toStringTag], 'SubtleCrypto')
  assert.match(web.randomUUID(), uuid)
  const view = new Uint16Array(3)
  assert.equal(web.getRandomValues(view), view)
  return 'ok'
}

export async function keyInterop(require, { globalEntry = false } = {}) {
  const api = require('node:crypto')
  const { KeyObject } = api
  const subtle = globalEntry ? globalThis.crypto.subtle : api.subtle
  const assert = require('node:assert/strict')
  const bytes = Buffer.from('interoperability')
  const digest = await subtle.digest('SHA-256', bytes)
  const prefix = api.createHash('sha256').update(bytes.subarray(0, 2))
  assert.deepEqual(prefix.copy().update(bytes.subarray(2)).digest(), Buffer.from(digest))
  const secret = api.createSecretKey(Buffer.from('test-key-fixture'))
  assert.equal(secret.type, 'secret')
  assert.equal(secret[Symbol.toStringTag], 'KeyObject')
  const key = secret.toCryptoKey('AES-GCM', true, ['encrypt', 'decrypt'])
  assert.ok(KeyObject.from(key).equals(secret))
  const parameters = { name: 'AES-GCM', iv: api.randomBytes(12) }
  const encrypted = await subtle.encrypt(parameters, key, bytes)
  const exported = await subtle.exportKey('jwk', key)
  const imported = await subtle.importKey('jwk', exported, 'AES-GCM', false, ['decrypt'])
  assert.deepEqual(Buffer.from(await subtle.decrypt(parameters, imported, encrypted)), bytes)
  const wrapping = await subtle.generateKey({ name: 'AES-KW', length: 128 }, false, ['wrapKey', 'unwrapKey'])
  const wrapped = await subtle.wrapKey('raw', key, wrapping, 'AES-KW')
  const restored = await subtle.unwrapKey('raw', wrapped, wrapping, 'AES-KW', 'AES-GCM', false, ['decrypt'])
  assert.deepEqual(Buffer.from(await subtle.decrypt(parameters, restored, encrypted)), bytes)
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const algorithm = { name: 'ECDSA', hash: 'SHA-256' }
  const signature = await subtle.sign(algorithm, pair.privateKey, bytes)
  const publicKey = await subtle.getPublicKey(pair.privateKey, ['verify'])
  assert.ok(await subtle.verify(algorithm, publicKey, signature, bytes))
  const first = api.generateKeySync('aes', { length: 128 })
  assert.equal(first.symmetricKeySize, 16)
  const second = await new Promise((resolve, reject) => {
    api.generateKey('hmac', { length: 256 }, (error, value) => error ? reject(error) : resolve(value))
  })
  assert.equal(second.symmetricKeySize, 32)
  assert.throws(() => new KeyObject('secret'), { code: 'ERR_INVALID_ARG_TYPE' })
  return 'ok'
}

function certificate(require) {
  const assert = require('node:assert/strict')
  const { inspect } = require('node:util')
  const api = require('node:crypto')
  const pem = require('node:tls').rootCertificates[0]
  const cert = new api.X509Certificate(pem)
  assert.ok(cert.subject.length > 0)
  assert.equal(cert.issuer, cert.subject)
  assert.equal(cert.issuerCertificate, undefined)
  assert.equal(cert.subjectAltName, undefined)
  assert.equal(cert.infoAccess, undefined)
  assert.equal(cert.keyUsage, undefined)
  assert.equal(cert.ca, true)
  assert.equal(cert.publicKey.type, 'public')
  assert.equal(cert.checkIssued(cert), true)
  assert.equal(cert.verify(cert.publicKey), true)
  assert.match(cert.signatureAlgorithm, /SHA384/i)
  assert.equal(cert.signatureAlgorithmOid, '1.2.840.10045.4.3.3')
  assert.equal(cert.validFromDate.getTime(), Date.parse(cert.validFrom))
  assert.equal(cert.validToDate.getTime(), Date.parse(cert.validTo))
  assert.ok(cert.validToDate > cert.validFromDate)
  assert.ok(Buffer.isBuffer(cert.raw))
  const encoded = new api.X509Certificate(cert.raw).toString()
  assert.match(encoded, /^-----BEGIN CERTIFICATE-----\n/)
  assert.deepEqual(new api.X509Certificate(encoded).raw, cert.raw)
  assert.equal(cert.toJSON(), cert.toString())
  assert.equal(cert.checkHost('fixture.invalid'), undefined)
  assert.equal(cert.checkEmail('test@fixture.invalid'), undefined)
  assert.equal(cert.checkIP('127.0.0.1'), undefined)
  const legacy = cert.toLegacyObject()
  assert.equal(legacy.serialNumber, cert.serialNumber)
  assert.deepEqual(legacy.raw, cert.raw)
  for (const [key, size] of [['fingerprint', 20], ['fingerprint256', 32], ['fingerprint512', 64]]) {
    assert.equal(cert[key].split(':').length, size)
    assert.equal(legacy[key], cert[key])
  }
  const summary = cert[inspect.custom](2, { depth: 2 }, inspect)
  assert.ok(summary.includes(cert.fingerprint256))
  return 'ok'
}

function x509Case() {
  const p = 'X509Certificate.prototype.'
  return scenario('certificate', certificate, {}, {
    constructor: ['X509Certificate'],
    getter: ['subject', 'issuer', 'issuerCertificate', 'subjectAltName', 'infoAccess', 'keyUsage', 'ca', 'publicKey',
      'signatureAlgorithm', 'signatureAlgorithmOid', 'validFromDate', 'validToDate', 'validFrom', 'validTo', 'raw',
      'serialNumber', 'fingerprint', 'fingerprint256', 'fingerprint512'].map(k => p + k),
    call: [
      ...['checkIssued', 'verify', 'toString', 'toJSON', 'checkHost', 'checkEmail', 'checkIP', 'toLegacyObject'].map(k => p + k),
      'X509Certificate.prototype[Symbol.for("nodejs.util.inspect.custom")]',
    ],
  })
}

function publicRequests(require, { spkac, pem, publicRequest }) {
  const { Certificate } = require('node:crypto')
  const assert = require('node:assert/strict')
  for (const owner of [Certificate, new Certificate()]) {
    assert.equal(owner.exportChallenge(spkac).toString(), 'this-is-a-challenge')
    assert.equal(owner.exportPublicKey(spkac).toString().trim(), pem.trim())
    // 正向验签沿用工程测试夹具的 SHA-256 签名请求，只传输公钥、挑战和签名。
    assert.equal(owner.verifySpkac(publicRequest), true)
    assert.equal(owner.exportChallenge(publicRequest).toString(), 'android-fixture')
  }
  return 'ok'
}

function publicRequestCase(sourceDir) {
  const read = name => readFileSync(join(sourceDir, 'test/fixtures/keys', name), 'utf8')
  return scenario('certificate-requests', publicRequests, {
    spkac: read('rsa_spkac.spkac'), pem: read('rsa_public.pem'), publicRequest: request().spkac,
  }, {
    constructor: ['Certificate'],
    call: ['Certificate.', 'Certificate.prototype.'].flatMap(prefix =>
      ['exportChallenge', 'exportPublicKey', 'verifySpkac'].map(name => prefix + name)),
  })
}
