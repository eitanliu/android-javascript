// 固定公开测试种子只用于互操作验证。测试产物交换密文和摘要，不写入设备或用户密钥。
module.exports = async function exchange(load, incoming) {
  const crypto = load('node:crypto')
  const assert = load('node:assert/strict')
  const names = ['ml-kem-512', 'ml-kem-768', 'ml-kem-1024']
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
  const { subtle } = crypto
  const result = await Promise.all(names.map(async (asymmetricKeyType, index) => {
    const seed = Buffer.alloc(64, index + 1)
    const key = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType })
    const algorithm = asymmetricKeyType.toUpperCase()
    const privateKey = await subtle.importKey('raw-seed', seed, algorithm, false, ['decapsulateBits', 'decapsulateKey'])
    const publicKey = await subtle.getPublicKey(privateKey, ['encapsulateKey'])
    if (incoming) {
      const { ciphertext, expected, web } = incoming[index]
      const data = Buffer.from(ciphertext, 'base64')
      assert.equal(digest(crypto.decapsulate(key, data)), expected)
      assert.equal(digest(Buffer.from(await subtle.decapsulateBits(algorithm, privateKey, data))), expected)
      const wrappingKey = await subtle.decapsulateKey(
        algorithm, privateKey, Buffer.from(web.ciphertext, 'base64'), 'AES-KW', false, ['unwrapKey'],
      )
      const opened = await subtle.unwrapKey(
        'jwk', Buffer.from(web.wrapped, 'base64'), wrappingKey, 'AES-KW', 'AES-GCM', true, ['decrypt'],
      )
      assert.equal(digest(Buffer.from(await subtle.exportKey('raw', opened))), web.digest)
    }
    const output = crypto.encapsulate(crypto.createPublicKey(key))
    const stored = await subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, ['decrypt'])
    const envelope = await subtle.encapsulateKey(algorithm, publicKey, 'AES-KW', false, ['wrapKey'])
    const wrapped = await subtle.wrapKey('jwk', stored, envelope.sharedKey, 'AES-KW')
    return {
      ciphertext: output.ciphertext.toString('base64'),
      expected: digest(output.sharedKey),
      web: {
        ciphertext: Buffer.from(envelope.ciphertext).toString('base64'),
        wrapped: Buffer.from(wrapped).toString('base64'),
        digest: digest(Buffer.from(await subtle.exportKey('raw', stored))),
      },
    }
  }))
  const curves = [
    ['prime256v1', 'P-256', 32], ['secp384r1', 'P-384', 48], ['secp521r1', 'P-521', 66],
    ['x25519', 'X25519', 32, '302e020100300506032b656e04220420'],
    ['x448', 'X448', 56, '3046020100300506032b656f043a0438'],
  ]
  for (const [name, crv, size, prefix] of curves) {
    const seed = Buffer.alloc(size, 1)
    let key
    if (prefix) {
      const data = Buffer.concat([Buffer.from(prefix, 'hex'), seed])
      key = crypto.createPrivateKey({ key: data, format: 'der', type: 'pkcs8' })
    } else {
      const generator = crypto.createECDH(name)
      generator.setPrivateKey(seed)
      const point = generator.getPublicKey()
      key = crypto.createPrivateKey({
        format: 'jwk',
        key: {
          kty: 'EC', crv, d: seed.toString('base64url'),
          x: point.subarray(1, size + 1).toString('base64url'),
          y: point.subarray(size + 1).toString('base64url'),
        },
      })
    }
    if (incoming) {
      const other = incoming[result.length]
      assert.equal(other.name, name)
      const output = crypto.decapsulate(key, Buffer.from(other.ciphertext, 'base64'))
      assert.equal(digest(output), other.expected, name)
    }
    const { ciphertext, sharedKey } = crypto.encapsulate(crypto.createPublicKey(key))
    result.push({ name, ciphertext: ciphertext.toString('base64'), expected: digest(sharedKey) })
  }
  return result
}
