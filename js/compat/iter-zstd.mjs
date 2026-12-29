import { constants, zstdCompressSync } from 'node:zlib'
import { streamIteratorFlag } from './protocol.mjs'

// 仅使用本地生成的文本字典。两种原生帧都依赖字典，另一个帧省略了原始长度。
function material() {
  const dictionary = Buffer.from(Array.from({ length: 1000 }, (_, i) =>
    i.toString(36) + '-' + String.fromCharCode(i % 94 + 32)).join(' '))
  const input = Buffer.from(dictionary.subarray(1000, 1800).toString().repeat(1400))
  return { dictionary, input }
}

async function dictionaries(create, encoded, sync) {
  const assert = require('node:assert/strict')
  const { bytes, bytesSync, pull, pullSync } = require('node:stream/iter')
  const { compressZstd, compressZstdSync, decompressZstd, decompressZstdSync } = require('node:zlib/iter')
  const { dictionary, input } = create()
  const storage = Buffer.concat([Buffer.of(1), dictionary, Buffer.of(2)])
  const options = { dictionary: new DataView(storage.buffer, storage.byteOffset + 1, dictionary.length) }
  const [fixed, dynamic] = encoded.map(item => Buffer.from(item, 'base64'))
  assert.equal(dynamic[4] & 0xe0, 0)
  assert.ok(fixed[4] & 0xe0)
  // 每个字节单独提交，包含空的可跳过帧与两种内容长度头。只对照解压字节，不要求压缩器输出完全相同。
  const combined = Buffer.concat([fixed, Buffer.of(0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0), dynamic])
  const parts = Array.from(combined, byte => [Uint8Array.of(byte)])
  const restored = sync ? bytesSync(pullSync(parts, decompressZstdSync(options))) :
    await bytes(pull(parts, decompressZstd(options)))
  assert.equal(restored.byteLength, input.length * 2)
  assert.ok(input.equals(restored.subarray(0, input.length)))
  assert.ok(input.equals(restored.subarray(input.length)))
  const error = { code: 'ZSTD_error_corruption_detected', errno: 20 }
  for (const opt of [{}, { dictionary: Buffer.from('bad') }]) {
    if (sync) assert.throws(() => bytesSync(pullSync(dynamic, decompressZstdSync(opt))), error)
    else await assert.rejects(bytes(pull(dynamic, decompressZstd(opt))), error)
  }
  const data = sync ? bytesSync(pullSync(input, compressZstdSync(options))) :
    await bytes(pull(input, compressZstd(options)))
  const roundtrip = sync ? bytesSync(pullSync(data, decompressZstdSync(options))) :
    await bytes(pull(data, decompressZstd(options)))
  assert.ok(input.equals(roundtrip))
  await assert.rejects(bytes(pull(data, decompressZstd())), error)
  return input.length
}

async function prefixes(require) {
  const assert = require('node:assert/strict')
  const { bytes, pull } = require('node:stream/iter')
  const { decompressZstd } = require('node:zlib/iter')
  for (const [prefix, code] of [
    [[0x28], 'Z_BUF_ERROR'], [[0x28, 0xb5, 0x2f], 'Z_BUF_ERROR'], [[0x5f, 0x2a], 'Z_BUF_ERROR'],
    [[0x28, 0], 'ZSTD_error_prefix_unknown'], [[0x28, 0xb5, 0], 'ZSTD_error_prefix_unknown'],
    [[0x50, 0], 'ZSTD_error_prefix_unknown'], [[0x5e, 0x2a, 0], 'ZSTD_error_prefix_unknown'],
  ]) {
    const parts = prefix.map(byte => [Uint8Array.of(byte)])
    await assert.rejects(bytes(pull(parts, decompressZstd())), { code })
  }
  return 'ok'
}

async function classic(create, encoded, mode) {
  const assert = require('node:assert/strict')
  const zlib = require('node:zlib')
  const { promisify } = require('node:util')
  const { buffer } = require('node:stream/consumers')
  const { input, dictionary } = create()
  const [fixed, dynamic] = encoded.map(item => Buffer.from(item, 'base64'))
  const pair = Buffer.concat([dynamic, fixed])
  const options = { dictionary }
  async function collect(stream, bytes) {
    stream.reset()
    const result = buffer(stream)
    for (let i = 0; i < bytes.length; i += 1021) stream.write(bytes.subarray(i, i + 1021))
    stream.end()
    return result
  }
  let data, packed
  if (mode === 'sync') {
    const info = zlib.zstdDecompressSync(pair, { ...options, info: true })
    assert.equal(info.engine.bytesWritten, pair.length)
    data = info.buffer
    packed = zlib.zstdCompressSync(input, options)
  } else if (mode === 'callback') {
    const decode = promisify(zlib.zstdDecompress)
    const encode = promisify(zlib.zstdCompress)
    const [first, second] = await Promise.all([decode(dynamic, options), decode(fixed, options)])
    data = Buffer.concat([first, second])
    packed = await encode(input, options)
  } else {
    const stream = zlib.createZstdDecompress(options)
    stream.reset()
    const output = buffer(stream)
    for (const byte of pair) stream.write(Buffer.of(byte))
    stream.end()
    data = await output
    assert.equal(stream.bytesWritten, pair.length)
    packed = await collect(zlib.createZstdCompress(options), input)
  }
  assert.equal(data.length, input.length * 2)
  assert.ok(data.subarray(0, input.length).equals(input))
  assert.ok(data.subarray(input.length).equals(input))
  assert.ok(zlib.zstdDecompressSync(packed, options).equals(input))
  const invalid = { code: 'ZSTD_error_corruption_detected', errno: 20 }
  assert.throws(() => zlib.zstdDecompressSync(packed), invalid)
  assert.throws(() => zlib.zstdDecompressSync(packed, { dictionary: Buffer.from('bad') }), invalid)
  const trailing = Buffer.concat([fixed, Buffer.from('junk')])
  const described = zlib.zstdDecompressSync(trailing, { ...options, info: true })
  assert.equal(described.engine.bytesWritten, fixed.length)
  assert.ok(described.buffer.equals(input))
  assert.throws(() => zlib.zstdDecompressSync(trailing, { ...options, rejectGarbageAfterEnd: true }), {
    code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
  })
  return input.length
}

export function iterZstdCases() {
  const { dictionary, input } = material()
  const encoded = [1, 0].map(flag => zstdCompressSync(input, {
    dictionary, params: { [constants.ZSTD_c_contentSizeFlag]: flag },
  }).toString('base64'))
  const sample = (name, methods, source) => {
    const id = 'behavior/iter-zstd-' + name
    return {
      id, filename: id + '.cjs', category: 'behavior', source, flags: [streamIteratorFlag],
      modules: ['node:stream/iter', 'node:zlib/iter'],
      apis: methods.map(key => 'node:zlib/iter.' + key),
      iterVerificationTypes: Object.fromEntries(methods.map(key => ['node:zlib/iter.' + key, name === 'prefix' ? 'error' : 'call'])),
    }
  }
  return [
    ...['sync', 'callback', 'stream'].map(mode => {
      const id = 'behavior/codec-zstd-dictionary-' + mode
      const apis = ['Compress', 'Decompress'].map(method => 'node:zlib.' + (mode === 'stream' ? 'createZstd' : 'zstd') +
        method + (mode === 'sync' ? 'Sync' : ''))
      return {
        id, category: 'behavior', filename: id + '.cjs', modules: ['node:zlib'], apis,
        verifiedApis: apis, verificationTypes: Object.fromEntries(apis.map(key => [key, 'call'])),
        verifiedBranches: Object.fromEntries(apis.map(key => [key, 'dictionary'])),
        source: 'return await (' + classic.toString() + ')(' + material.toString() + ', ' +
          JSON.stringify(encoded) + ', ' + JSON.stringify(mode) + ')',
      }
    }),
    sample('prefix', ['decompressZstd'], 'return await (' + prefixes.toString() + ')(require)'),
    ...[true, false].map(sync => sample('dictionary-' + (sync ? 'sync' : 'async'),
      ['compressZstd', 'decompressZstd'].map(name => sync ? name + 'Sync' : name),
      'return await (' + dictionaries.toString() + ')(' + material.toString() + ', ' +
        JSON.stringify(encoded) + ', ' + sync + ')')),
  ]
}
