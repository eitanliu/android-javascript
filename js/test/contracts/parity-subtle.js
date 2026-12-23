const assert = require('node:assert/strict')
const { subtle, randomBytes, hkdfSync, pbkdf2Sync } = require('node:crypto')
const aes = { name: 'AES-GCM', length: 128 }
const key = await subtle.generateKey(aes, true, ['encrypt', 'decrypt'])
const raw = Buffer.from(await subtle.exportKey('raw-secret', key))
const privateKey = await subtle.importKey('raw', raw, aes, false, ['encrypt'])
for (const name of ['AES-KW', 'AES-GCM']) {
  const wrap = await subtle.generateKey({ name, length: 256 }, false, ['wrapKey', 'unwrapKey'])
  for (const format of ['raw', 'jwk']) {
    const options = name === 'AES-KW' ? name : { name, iv: randomBytes(12) }
    const encoded = await subtle.wrapKey(format, key, wrap, options)
    assert.ok(encoded instanceof ArrayBuffer)
    const decoded = await subtle.unwrapKey(format, encoded, wrap, options, aes, true, ['decrypt'])
    assert.deepStrictEqual(decoded.usages, ['decrypt'])
    assert.deepStrictEqual(Buffer.from(await subtle.exportKey('raw', decoded)), raw)
    await assert.rejects(subtle.wrapKey(format, privateKey, wrap, options), { name: 'InvalidAccessError' })
    await assert.rejects(subtle.wrapKey(format, key, key, options), { name: 'InvalidAccessError' })
  }
}
for (const name of ['HKDF', 'PBKDF2']) {
  const base = await subtle.importKey('raw', raw, name, false, ['deriveKey', 'deriveBits'])
  const params = { name, hash: 'SHA-256', salt: randomBytes(16), info: Buffer.from('test'), iterations: 1000 }
  const expected = name === 'HKDF' ? Buffer.from(hkdfSync('sha256', raw, params.salt, params.info, 16))
    : pbkdf2Sync(raw, params.salt, params.iterations, 16, 'sha256')
  const generated = await subtle.deriveKey(params, base, aes, true, ['encrypt'])
  assert.deepStrictEqual(Buffer.from(await subtle.exportKey('raw', generated)), expected)
  assert.deepStrictEqual(Buffer.from(await subtle.deriveBits(params, base, 128)), expected)
  await assert.rejects(subtle.importKey('raw', raw, name, true, ['deriveKey']), { name: 'SyntaxError' })
}
for (const options of ['X25519', { name: 'ECDH', namedCurve: 'P-256' }]) {
  const pair = await subtle.generateKey(options, false, ['deriveKey'])
  const publicKey = await subtle.getPublicKey(pair.privateKey, [])
  assert.ok(publicKey.extractable)
  const expected = Buffer.from(await subtle.exportKey('raw', pair.publicKey))
  assert.deepStrictEqual(Buffer.from(await subtle.exportKey('raw-public', publicKey)), expected)
  const imported = await subtle.importKey('raw-public', expected, options, true, [])
  const peer = await subtle.generateKey(options, false, ['deriveBits'])
  const name = publicKey.algorithm.name
  const generated = await subtle.deriveKey({ name, public: peer.publicKey }, pair.privateKey, aes, true, ['encrypt'])
  const bytes = await subtle.deriveBits({ name, public: imported }, peer.privateKey, 128)
  assert.deepStrictEqual(Buffer.from(await subtle.exportKey('raw', generated)), Buffer.from(bytes))
  await assert.rejects(subtle.getPublicKey(publicKey, []), { name: 'InvalidAccessError' })
  await assert.rejects(subtle.deriveBits({ name, public: peer.publicKey }, pair.privateKey, 128), { name: 'InvalidAccessError' })
}
for (const algorithm of ['ML-KEM-512', 'ML-KEM-768', 'ML-KEM-1024']) {
  const usages = ['encapsulateKey', 'decapsulateKey', 'encapsulateBits', 'decapsulateBits']
  const pair = await subtle.generateKey(algorithm, true, usages)
  assert.deepStrictEqual(pair.publicKey.usages, ['encapsulateKey', 'encapsulateBits'])
  const publicKey = await subtle.getPublicKey(pair.privateKey, ['encapsulateBits'])
  const seed = await subtle.exportKey('raw-seed', pair.privateKey)
  const secret = await subtle.importKey('raw-seed', seed, algorithm, false, ['decapsulateBits', 'decapsulateKey'])
  const bits = await subtle.encapsulateBits(algorithm, publicKey)
  const recovered = await subtle.decapsulateBits(algorithm, secret, bits.ciphertext)
  assert.ok(recovered instanceof ArrayBuffer)
  assert.deepStrictEqual(Buffer.from(recovered), Buffer.from(bits.sharedKey))
  const sealed = await subtle.encapsulateKey(algorithm, pair.publicKey, aes, true, ['encrypt'])
  const opened = await subtle.decapsulateKey(algorithm, secret, sealed.ciphertext, aes, true, ['decrypt'])
  assert.equal(sealed.sharedKey.algorithm.length, 256)
  assert.equal(opened.algorithm.length, 256)
  assert.deepStrictEqual(Buffer.from(await subtle.exportKey('raw', opened)), Buffer.from(await subtle.exportKey('raw', sealed.sharedKey)))
  await assert.rejects(subtle.encapsulateKey(algorithm, publicKey, aes, true, ['encrypt']), { name: 'InvalidAccessError' })
  await assert.rejects(subtle.decapsulateBits(algorithm, secret, Buffer.alloc(2)), { name: 'OperationError' })
}
'ok'
