import { brotliCompressSync, constants } from 'node:zlib'
import { streamIteratorFlag } from './protocol.mjs'

// 质量 6 时该样本会引用字典。两端解码同一份原生帧，另查各自编码结果是否实际依赖字典。
function material() {
  const dictionary = Buffer.from(Array.from({ length: 512 }, (_, i) => 'fixture:' + i.toString(36) + '-zlib-ref|').join(''))
  const input = dictionary.subarray(217, 4500)
  const storage = Buffer.concat([Buffer.of(1), dictionary, Buffer.of(2)])
  const view = new DataView(storage.buffer, storage.byteOffset + 1, dictionary.length)
  return { dictionary, input, view }
}

async function sync(sample) {
  const assert = require('node:assert/strict')
  const api = require('node:zlib')
  const { dictionary, input, view, frame, failure, params } = sample
  const raw = dictionary.buffer.slice(dictionary.byteOffset, dictionary.byteOffset + dictionary.length)
  assert.deepEqual(api.brotliDecompressSync(frame, { dictionary: raw }), input)
  const encoded = api.brotliCompressSync(input, { dictionary: view, params })
  assert.deepEqual(api.brotliDecompressSync(encoded, { dictionary }), input)
  for (const data of [frame, encoded]) {
    assert.throws(() => api.brotliDecompressSync(data), failure)
    assert.throws(() => api.brotliDecompressSync(data, { dictionary: Buffer.from('wrong') }), failure)
  }
  // 原始字典不携带内容校验。同长度的错误字典可正常解码，但还原内容不同。
  const incorrect = api.brotliDecompressSync(frame, { dictionary: Buffer.alloc(dictionary.length, 65) })
  assert.equal(incorrect.length, input.length)
  assert.notDeepEqual(incorrect, input)
  return input.length
}

async function callback(sample) {
  const assert = require('node:assert/strict')
  const api = require('node:zlib')
  const { input, view, frame, failure, params } = sample
  const encode = () => new Promise((resolve, reject) => {
    api.brotliCompress(input, { dictionary: view, params }, (error, data) => error ? reject(error) : resolve(data))
  })
  const decode = (data, dictionary) => new Promise((resolve, reject) => {
    api.brotliDecompress(data, { dictionary }, (error, result) => error ? reject(error) : resolve(result))
  })
  assert.deepEqual(await decode(frame, view), input)
  await assert.rejects(decode(frame), failure)
  const encoded = await encode()
  assert.deepEqual(await decode(encoded, view), input)
  await assert.rejects(decode(encoded, Buffer.from('wrong')), failure)
  return input.length
}

async function stream(sample) {
  const assert = require('node:assert/strict')
  const api = require('node:zlib')
  const { finished } = require('node:stream/promises')
  const { input, dictionary, frame, failure, params } = sample
  async function collect(codec, source) {
    const parts = []
    try {
      codec.reset()
      codec.on('data', chunk => parts.push(chunk))
      const done = finished(codec)
      codec.write(source.subarray(0, 1))
      codec.end(source.subarray(1))
      await done
      return Buffer.concat(parts)
    } finally {
      codec.destroy()
    }
  }
  const decode = (data, dict) => collect(api.createBrotliDecompress({ dictionary: dict }), data)
  assert.deepEqual(await decode(frame, dictionary), input)
  await assert.rejects(decode(frame, Buffer.from('wrong')), failure)
  const encoded = await collect(api.createBrotliCompress({ dictionary, params }), input)
  assert.deepEqual(await decode(encoded, dictionary), input)
  await assert.rejects(decode(encoded), failure)
  return input.length
}

async function iterate(sample, synchronous) {
  const assert = require('node:assert/strict')
  const { pull, pullSync, bytes, bytesSync } = require('node:stream/iter')
  const { compressBrotli, decompressBrotli, compressBrotliSync, decompressBrotliSync } = require('node:zlib/iter')
  const { input, view, frame, failure, params } = sample
  const options = { dictionary: view, chunkSize: 64 }
  const pieces = Array.from(frame, value => [Uint8Array.of(value)])
  const chunks = [[input.subarray(0, 97)], [input.subarray(97)]]
  if (synchronous) {
    const decode = decompressBrotliSync(options)
    assert.ok(input.equals(bytesSync(pullSync(pieces, decode))))
    const encoded = bytesSync(pullSync(chunks, compressBrotliSync({ ...options, params })))
    assert.ok(input.equals(bytesSync(pullSync(encoded, decode))))
    assert.throws(() => bytesSync(pullSync(frame, decompressBrotliSync())), failure)
    const wrong = decompressBrotliSync({ dictionary: Buffer.from('wrong') })
    assert.throws(() => bytesSync(pullSync(encoded, wrong)), failure)
  } else {
    const decode = decompressBrotli(options)
    assert.ok(input.equals(await bytes(pull(pieces, decode))))
    const encoded = await bytes(pull(chunks, compressBrotli({ ...options, params })))
    assert.ok(input.equals(await bytes(pull(encoded, decode))))
    await assert.rejects(bytes(pull(frame, decompressBrotli())), failure)
    const wrong = decompressBrotli({ dictionary: Buffer.from('wrong') })
    await assert.rejects(bytes(pull(encoded, wrong)), failure)
  }
  return input.length
}

export function iterBrotliCases() {
  const { dictionary, input } = material()
  const params = { [constants.BROTLI_PARAM_QUALITY]: 6 }
  const encoded = brotliCompressSync(input, { dictionary, params }).toString('base64')
  const setup = `
    const sample = (${material.toString()})()
    sample.params = ${JSON.stringify(params)}
    sample.frame = Buffer.from('${encoded}', 'base64')
    sample.failure = { code: 'ERR__ERROR_FORMAT_DICTIONARY', errno: -12 }
  `
  const tests = [
    ['sync', sync, ['brotliCompressSync', 'brotliDecompressSync']],
    ['callback', callback, ['brotliCompress', 'brotliDecompress']],
    ['stream', stream, ['createBrotliCompress', 'createBrotliDecompress']],
  ].map(([label, run, methods]) => {
    const id = 'behavior/brotli-dictionary-' + label
    const apis = methods.map(key => 'node:zlib.' + key)
    return {
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:zlib'], apis,
      verifiedApis: apis, verificationTypes: Object.fromEntries(apis.map(path => [path, 'call'])),
      source: setup + 'return await (' + run.toString() + ')(sample)',
    }
  })
  for (const synchronous of [true, false]) {
    const id = 'behavior/iter-brotli-dictionary-' + (synchronous ? 'sync' : 'async')
    const suffix = synchronous ? 'Sync' : ''
    const apis = [
      'node:zlib/iter.compressBrotli' + suffix, 'node:zlib/iter.decompressBrotli' + suffix,
      'node:stream/iter.pull' + suffix, 'node:stream/iter.bytes' + suffix,
    ]
    tests.push({
      id, filename: id + '.cjs', category: 'behavior', modules: ['node:zlib/iter', 'node:stream/iter'], apis,
      flags: [streamIteratorFlag], iterVerificationTypes: Object.fromEntries(apis.map(path => [path, 'call'])),
      source: setup + 'return await (' + iterate.toString() + ')(sample, ' + synchronous + ')',
    })
  }
  return tests
}
