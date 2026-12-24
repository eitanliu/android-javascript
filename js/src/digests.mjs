import { md5, ripemd160, sha1 } from '@noble/hashes/legacy.js'
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from '@noble/hashes/sha2.js'
import { blake2b, blake2s } from '@noble/hashes/blake2.js'
import { createHasher } from '@noble/hashes/utils.js'
import { SM3 } from '@li0ard/sm3'
import {
  Keccak, sha3_224, sha3_256, sha3_384, sha3_512, keccak_224, keccak_256, keccak_384, keccak_512, shake128, shake256,
} from '@noble/hashes/sha3.js'

// 对接 OpenSSL 的组合摘要和固定输出格式。状态更新、复制和摘要运算由依赖库完成。
class DigestFormat {
  constructor(states, length) {
    this.states = states
    this.outputLen = length
    this.blockLen = states[0].blockLen
  }
  update(bytes) {
    for (const state of this.states) state.update(bytes)
    return this
  }
  digestInto(target) {
    let offset = 0
    for (const state of this.states) {
      const value = state.digest()
      target.set(value.subarray(0, this.outputLen - offset), offset)
      offset += value.length
    }
  }
  digest() {
    const result = new Uint8Array(this.outputLen)
    this.digestInto(result)
    return result
  }
  clone() {
    return new DigestFormat(this.states.map(state => state.clone()), this.outputLen)
  }
  destroy() {
    for (const state of this.states) state.destroy()
  }
}

const joint = createHasher(() => new DigestFormat([md5.create(), sha1.create()], 36))
const sha256_192 = createHasher(() => new DigestFormat([sha256.create()], 24))
const sm3 = createHasher(() => new SM3())
// OpenSSL EVP_MD-KECCAK-KMAC 是可变长度摘要，与需要密钥的 KMAC 消息认证接口不同。
const keccak128 = createHasher(({ dkLen = 32 } = {}) => new Keccak(168, 0x04, dkLen, true))
const keccak256 = createHasher(({ dkLen = 64 } = {}) => new Keccak(136, 0x04, dkLen, true))
const variableOutput = new Set([shake128, shake256, keccak128, keccak256])

// 算法与兼容名称逐项映射，所有实际计算交给已安装的摘要库。
const groups = [
  [md5, 'md5', 'RSA-MD5', 'md5WithRSAEncryption', 'ssl3-md5'],
  [sha1, 'sha1', 'sha-1', 'RSA-SHA1', 'RSA-SHA1-2', 'sha1WithRSAEncryption', 'ssl3-sha1'],
  [ripemd160, 'ripemd160', 'ripemd', 'ripemd-160', 'rmd160', 'RSA-RIPEMD160', 'ripemd160WithRSA'],
  [blake2b, 'blake2b512', 'blake2b-512'],
  [blake2s, 'blake2s256', 'blake2s-256'],
  [shake128, 'shake128', 'shake-128'],
  [shake256, 'shake256', 'shake-256'],
  [joint, 'md5-sha1'],
  [sha256_192, 'sha-256/192', 'sha2-256/192', 'sha256-192'],
  [sm3, 'RSA-SM3', 'sm3', 'sm3WithRSAEncryption'],
  [keccak128, 'keccak-kmac128', 'keccak-kmac-128'],
  [keccak256, 'keccak-kmac256', 'keccak-kmac-256'],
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

export function fixedDigest(name) {
  const algorithm = hashFor(name)
  if (variableOutput.has(algorithm)) throw new Error('Variable output is not supported for this operation')
  return algorithm
}

export function createState(name, outputLength) {
  const algo = hashFor(name)
  if (outputLength === undefined) return algo.create()
  if (typeof outputLength !== 'number') {
    throw Object.assign(new TypeError('Invalid output length'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  if (!Number.isInteger(outputLength) || outputLength < 0 || outputLength > 0xffffffff) {
    throw Object.assign(new RangeError('Invalid output length'), { code: 'ERR_OUT_OF_RANGE' })
  }
  if (!variableOutput.has(algo) && outputLength !== algo.outputLen) {
    throw Object.assign(new RangeError('Unexpected digest length'), { code: 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH' })
  }
  return algo.create({ dkLen: outputLength })
}
