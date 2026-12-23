import { md5, ripemd160, sha1 } from '@noble/hashes/legacy.js'
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from '@noble/hashes/sha2.js'
import { blake2b, blake2s } from '@noble/hashes/blake2.js'
import {
  sha3_224, sha3_256, sha3_384, sha3_512, keccak_224, keccak_256, keccak_384, keccak_512, shake128, shake256,
} from '@noble/hashes/sha3.js'

// 算法与兼容名称逐项映射，所有实际计算交给已安装的摘要库。
const groups = [
  [md5, 'md5', 'RSA-MD5', 'md5WithRSAEncryption', 'ssl3-md5'],
  [sha1, 'sha1', 'sha-1', 'RSA-SHA1', 'RSA-SHA1-2', 'sha1WithRSAEncryption', 'ssl3-sha1'],
  [ripemd160, 'ripemd160', 'ripemd', 'ripemd-160', 'rmd160', 'RSA-RIPEMD160', 'ripemd160WithRSA'],
  [blake2b, 'blake2b512', 'blake2b-512'],
  [blake2s, 'blake2s256', 'blake2s-256'],
  [shake128, 'shake128', 'shake-128'],
  [shake256, 'shake256', 'shake-256'],
]
for (const [bits, sha2, sha3, keccak] of [
  [224, sha224, sha3_224, keccak_224],
  [256, sha256, sha3_256, keccak_256],
  [384, sha384, sha3_384, keccak_384],
  [512, sha512, sha3_512, keccak_512],
]) {
  groups.push(
    [sha2, 'sha' + bits, 'sha-' + bits, 'sha2-' + bits, 'RSA-SHA' + bits, 'sha' + bits + 'WithRSAEncryption'],
    [sha3, 'sha3-' + bits, 'RSA-SHA3-' + bits, 'id-rsassa-pkcs1-v1_5-with-sha3-' + bits],
    [keccak, 'keccak-' + bits],
  )
}
for (const [bits, fn] of [[224, sha512_224], [256, sha512_256]]) {
  groups.push([fn, 'sha512-' + bits, 'sha-512/' + bits, 'sha2-512/' + bits,
    'RSA-SHA512/' + bits, 'sha512-' + bits + 'WithRSAEncryption'])
}
const algorithms = new Map()
export const digestNames = []
for (const [fn, ...names] of groups) {
  for (const name of names) {
    digestNames.push(name)
    algorithms.set(name.toLowerCase(), fn)
  }
}
digestNames.sort()

export function hashFor(name) {
  const hash = algorithms.get(name.toLowerCase())
  if (!hash) throw new Error('Unsupported digest: ' + name)
  return hash
}

export function createState(name, outputLength) {
  const algo = hashFor(name)
  if (outputLength === undefined) return algo.create()
  if (!Number.isSafeInteger(outputLength) || outputLength < 0 || outputLength > 1024 * 1024) {
    throw new RangeError('Invalid output length')
  }
  if (![shake128, shake256].includes(algo) && outputLength !== algo.outputLen) {
    throw new RangeError('Unexpected digest length')
  }
  return algo.create({ dkLen: outputLength })
}
