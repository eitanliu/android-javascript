// 固定公开测试种子只用于互操作验证。测试产物交换密文和摘要，不写入设备或用户密钥。
module.exports = function exchange(load, incoming) {
  const crypto = load('node:crypto')
  const assert = load('node:assert/strict')
  const names = ['ml-kem-512', 'ml-kem-768', 'ml-kem-1024']
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
  return names.map((asymmetricKeyType, index) => {
    const seed = Buffer.alloc(64, index + 1)
    const key = crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType })
    if (incoming) {
      const { ciphertext, expected } = incoming[index]
      const data = Buffer.from(ciphertext, 'base64')
      assert.equal(digest(crypto.decapsulate(key, data)), expected)
    }
    const output = crypto.encapsulate(crypto.createPublicKey(key))
    return { ciphertext: output.ciphertext.toString('base64'), expected: digest(output.sharedKey) }
  })
}
