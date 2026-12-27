import { streamIteratorFlag } from './protocol.mjs'

// 每个格式都从未加载编解码器的新会话开始。压缩字节可以不同，分别与传统格式的对端入口互读。
async function roundTrip(format) {
  const assert = require('node:assert/strict')
  const api = require('node:zlib/iter')
  const zlib = require('node:zlib')
  const { from, fromSync, pull, pullSync, bytes, bytesSync } = require('node:stream/iter')
  const input = Buffer.alloc(131089)
  for (let i = 0; i < input.length; i++) input[i] = (i * 17 + (i >>> 8)) & 255
  const pieces = [input.subarray(0, 17), input.subarray(17, 65537), input.subarray(65537)]
  const decode = { Deflate: 'inflateSync', Gzip: 'gunzipSync', Brotli: 'brotliDecompressSync', Zstd: 'zstdDecompressSync' }[format]
  const encoded = api['compress' + format + 'Sync']({ chunkSize: 256 })
  const decoded = api['decompress' + format + 'Sync']()
  const sync = bytesSync(pullSync(fromSync(pieces), encoded))
  assert.deepEqual(zlib[decode](sync), input)
  assert.deepEqual(Buffer.from(bytesSync(pullSync(fromSync(sync), decoded))), input)
  const pack = api['compress' + format]()
  const unpack = api['decompress' + format]()
  for (const transform of [pack, unpack, encoded, decoded]) {
    assert.equal(Object.getPrototypeOf(transform), null)
    assert.equal(typeof transform.transform, 'function')
    assert.equal(transform.transform.length, transform === pack || transform === unpack ? 2 : 1)
  }
  // 同一描述符重复使用要重新初始化状态。分成单字节传入，覆盖帧头和尾部跨批次的情况。
  async function* split(data) {
    for (let i = 0; i < data.length; i++) yield data.subarray(i, i + 1)
  }
  for (const data of [Buffer.from('分块测试'), Buffer.alloc(0), Buffer.from('again')]) {
    const compressed = await bytes(pull(from(data), pack))
    assert.deepEqual(zlib[decode](compressed), data)
    const result = await bytes(pull(from(split(compressed)), unpack))
    assert.deepEqual(Buffer.from(result), data)
  }
  const controller = new AbortController()
  const reason = new Error('cancelled')
  controller.abort(reason)
  await assert.rejects(async () => bytes(pull(from(input), pack, { signal: controller.signal })), error => error === reason)
  return format
}

async function frames() {
  const assert = require('node:assert/strict')
  const { fromSync, pullSync, textSync, bytesSync } = require('node:stream/iter')
  const { compressZstdSync, decompressZstdSync } = require('node:zlib/iter')
  const encode = (text, size) => bytesSync(pullSync(fromSync(text), compressZstdSync({ pledgedSrcSize: size })))
  const decode = input => textSync(pullSync(fromSync(input), decompressZstdSync()))
  const a = encode('甲', 3)
  const b = encode('乙', 3)
  assert.equal(decode([a, b]), '甲乙')
  assert.equal(decode([a, Buffer.from('junk'), b]), '甲')
  assert.throws(() => encode('甲', 1), { code: 'ZSTD_error_srcSize_wrong', errno: 72 })
  assert.throws(() => decode([a, b.subarray(0, 6)]), { code: 'Z_BUF_ERROR' })
  assert.throws(() => decode(Buffer.from('invalid')), { code: 'ZSTD_error_prefix_unknown' })
  return 'ok'
}

// 同一 gzip 序列在任意一处断开后都应读取完整的两个成员，包括刚好在前一帧结束时换块。
async function members() {
  const assert = require('node:assert/strict')
  const gzip = require('node:zlib').gzipSync
  const { from, fromSync, pull, pullSync, text, textSync } = require('node:stream/iter')
  const { decompressGzip, decompressGzipSync } = require('node:zlib/iter')
  const left = '小块内容'.repeat(17)
  const right = '第二帧'.repeat(40)
  const input = Buffer.concat([gzip(left), gzip(right)])
  const decode = chunks => textSync(pullSync(fromSync(chunks), decompressGzipSync({ chunkSize: 64 })))
  const pieces = Array.from(input, value => [Uint8Array.of(value)])
  assert.equal(decode(pieces), left + right)
  assert.equal(await text(pull(from(pieces), decompressGzip({ chunkSize: 64 }))), left + right)
  for (let i = 1; i < input.length; i++) {
    assert.equal(decode([[input.subarray(0, i)], [input.subarray(i)]]), left + right)
  }
  assert.throws(() => decode(pieces.slice(0, -1)), { code: 'Z_BUF_ERROR', errno: -5 })
  return 'ok'
}

export function iterCodecCases() {
  return ['Gzip', 'Deflate', 'Brotli', 'Zstd', 'frames', 'members'].map(format => {
    const id = 'behavior/iter-codec-' + format.toLowerCase()
    const suffixes = format === 'frames' ? ['ZstdSync'] : [format, format + 'Sync']
    const apis = format === 'members' ? ['node:zlib/iter.decompressGzip', 'node:zlib/iter.decompressGzipSync'] :
      suffixes.flatMap(entry => ['compress', 'decompress'].map(prefix => 'node:zlib/iter.' + prefix + entry))
    const run = format === 'frames' ? frames : format === 'members' ? members : roundTrip
    return {
      id, category: 'behavior', filename: id + '.cjs', flags: [streamIteratorFlag],
      modules: ['node:zlib/iter', 'node:stream/iter', 'node:zlib'], apis,
      iterVerificationTypes: Object.fromEntries(apis.map(path => [path, 'call'])),
      source: 'return await (' + run.toString() + ')(' + JSON.stringify(format) + ')',
    }
  })
}
