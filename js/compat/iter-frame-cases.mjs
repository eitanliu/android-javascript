import { streamIteratorFlag } from './protocol.mjs'

// Node.js 24.24.0 在 macOS arm64 生成的首帧、第二帧及字典帧。生成器在 test/iter-frame.test.mjs。
// 保留实际输入字节，控制器构造清单时不加载实验模块或启动子进程。
export const frameSeeds = {
  Gzip: [
    'H4sIAAAAAAAAE0vMKchITEot0X2yY+2zae2JeLkAhXlwZi0AAAA=',
    'H4sIAAAAAAAAE6uorLIyNjKsgFAANXftvg4AAAA=',
    'H4sIAAAAAAAAEwXBhYJVBRSG0Vf5REBFf7x1dhBDNzN0w8C53d3Ku7PWUnWKlRoUaxUUGxnFVk6xU1DslRQHXaM46jpW0Q2sqptYTSdYXbewhm5jhe5gpruY6x4Wuo+lHmClHmJNPcJaeoy19QTr6CnW1TOsp+dYX6fYQGfYUC+wkV5iY73CJnqNTfUGm+ktNtc7bKH32FIfsJU+Ymt9wjb6jG31BdvpK7bXN+ygc+yo73hFP/CqSrymJl5XC2+ojRfq4KYu7urhoT6eGuClhnhTI7ylMd7WBO9oinc1w3ua430t8IGW+FArfKQ1PtYGn2iLT7XDZ9rjcx3whY74Uv/hK/2Pr/UT3wh8q9/wnS7ge/2OH3QRP+oSUdFloqo/iJr+JOr6i2joClHob8L0D+ESEbpKpP4lSlWIpqpESzWirTrRUYPoqiB6MqIvJwYKYqgkRrpGjHWdmOgGMdVNYqYTYq5bxEK3iaXuECvdJda6R2x0n9jqAbHTQ2KvR8RBj4mjnpAVPSWrekbW9Jys65Rs6Iws9II0vSRdr8jQazL1hiz1lmzqHdnSe7KtD2RHH8muPpE9fSb7+kIO9JUc6hs50jk51ndyoh/kVCU5U5Ocq0Uu1CaX6pArdcm1euRGfXKrAbnTkNxrRB40Jo+aUFY0paxqRlnTnLKuBWVDS8pCK0rTmvIXohDOXyADAAA=',
  ],
  Deflate: [
    'eF5LzCnISExKLdF9smPts2ntiXi5AP+zFy8=',
    'eF6rqKyyMjYyrIBQACTXBHc=',
    'eH3yPhNIG+16j3a9R7veuLveACtOwJ4=',
  ],
  Zstd: [
    'KLUv/QBYrQAAeGFscGhhYmV0LeS4reaWhwEAIs46',
    'KLUv/QBYcQAAeHl6OjMyMXh5ejozMjE=',
    'KLUv/QBYRQAAAAEAHf1eQSA=',
  ],
  Brotli: [
    'FywAACRakpFgiknBU/M1qsAB',
    'Fw0AAAR2wOaOZy9ELZHsHgs=',
    'Fx8DACQAorAYtfkN',
  ],
}

function inputs(format, seeds) {
  const [one, two, dict] = seeds.map(value => Buffer.from(value, 'base64'))
  const data = {
    one, two, both: Buffer.concat([one, two]),
    missing: one.subarray(0, -1), short: one.subarray(0, 2), empty: Buffer.alloc(0),
    garbage: Buffer.from('bad!!'), garbageShort: Buffer.of(2),
    tail: Buffer.concat([one, Buffer.from('junk')]),
    partial: Buffer.concat([one, two.subarray(0, 3)]),
    broken: Buffer.concat([one, two.subarray(0, -1)]),
    dict,
  }
  if (format === 'Zstd') {
    const skip = Buffer.of(0x53, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 9, 7)
    const empty = Buffer.of(0x53, 0x2a, 0x4d, 0x18, 0, 0, 0, 0)
    data.skip = Buffer.concat([skip, one, empty, two])
    data.skipOnly = skip
    data.skipBad = skip.subarray(0, -1)
    data.tailMagic = Buffer.concat([one, two.subarray(0, 4)])
    for (const bytes of [[40], [40, 0], [40, 181, 0], [80], [80, 0], [80, 42, 0], [40, 181, 47]]) {
      data['prefix' + bytes.join('-')] = Buffer.from(bytes)
    }
  }
  return data
}

async function probe(require, format, frames) {
  const { bytes, bytesSync, pull, pullSync } = require('node:stream/iter')
  const zlib = require('node:zlib/iter')
  // 动态选择同步入口前，只初始化本格式的编解码器。普通 Gzip 和 Deflate 不读取 WASM。
  if (format === 'Brotli') await bytes(pull(['warm'], zlib.compressBrotli()))
  if (format === 'Zstd') await bytes(pull(['warm'], zlib.compressZstd()))
  const dictionary = Buffer.from(Array.from({ length: 1000 }, (_, i) =>
    i.toString(36) + '-' + String.fromCharCode(i % 94 + 32)).join(' '))
  const rows = []
  for (const [name, input] of Object.entries(frames)) {
    const partitions = [
      ['whole', [input]],
      ['bytewise', Array.from(input, value => [Uint8Array.of(value)])],
    ]
    if (['one', 'both', 'skip'].includes(name)) {
      for (let i = 1; i < input.length; i++) {
        partitions.push(['split' + i, [[input.subarray(0, i)], [input.subarray(i)]]])
      }
    }
    for (const mode of name === 'dict' ? ['yes', 'no', 'wrong'] : ['no']) {
      const options = { chunkSize: 64 }
      if (mode === 'yes') options.dictionary = dictionary
      if (mode === 'wrong') options.dictionary = Buffer.from('abc')
      for (const [partition, source] of partitions) {
        // 所有双段切分点逐个走同步入口，整帧与逐字节输入另走异步入口。
        for (const sync of partition.startsWith('split') ? [true] : [true, false]) {
          const row = { format, name, mode, partition, sync }
          try {
            const transform = zlib['decompress' + format + (sync ? 'Sync' : '')](options)
            const output = sync ? bytesSync(pullSync(source, transform)) : await bytes(pull(source, transform))
            row.len = output.length
            row.value = Buffer.from(output).toString('base64')
          } catch (error) {
            row.error = error.code ?? error.name
            row.errno = error.errno
          }
          rows.push(row)
        }
      }
    }
  }
  return rows
}

export function iterFrameCases() {
  return Object.entries(frameSeeds).map(([format, seeds]) => {
    const id = 'behavior/iter-frames-' + format.toLowerCase()
    const apis = [
      'node:zlib/iter.decompress' + format, 'node:zlib/iter.decompress' + format + 'Sync',
      'node:stream/iter.bytes', 'node:stream/iter.bytesSync', 'node:stream/iter.pull', 'node:stream/iter.pullSync',
    ]
    return {
      id, filename: id + '.cjs', category: 'behavior', flags: [streamIteratorFlag],
      modules: ['node:stream/iter', 'node:zlib/iter'], apis,
      iterVerificationTypes: Object.fromEntries(apis.map(key => [key, 'call'])),
      source: 'const format = ' + JSON.stringify(format) + '\n' +
        'const frames = (' + inputs + ')(format, ' + JSON.stringify(seeds) + ')\n' +
        'return await (' + probe + ')(require, format, frames)',
    }
  })
}
