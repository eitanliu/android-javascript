module.exports = function exchange(load, { spkac, pem, bundle, spki, encrypted, kem, additionalRequests, additionalDigests }) {
  const c = load('node:crypto')
  const assert = load('node:assert/strict')
  assert.equal(c.Certificate.verifySpkac(spkac), true)
  const verifier = new c.Certificate()
  assert.equal(verifier.exportChallenge(spkac).toString(), 'android-fixture')
  assert.equal(verifier.exportPublicKey(spkac).toString(), pem)
  for (const request of additionalRequests) {
    assert.equal(c.Certificate.verifySpkac(request.spkac), true)
    assert.equal(verifier.exportChallenge(request.spkac).toString(), 'android-fixture')
    assert.equal(verifier.exportPublicKey(request.spkac).toString(), request.pem)
    const damaged = Buffer.from(request.spkac, 'base64')
    damaged[damaged.length - 1] ^= 1
    assert.equal(verifier.verifySpkac(damaged.toString('base64')), false)
  }
  assert.equal(verifier.verifySpkac('invalid'), false)
  assert.equal(verifier.exportChallenge('invalid'), '')
  const bytes = Buffer.from(bundle, 'base64')
  const result = c.parsePKCS12(bytes, { passphrase: 'fixture' })
  assert.equal(result.certificate.subject, 'CN=fixture.test')
  assert.deepStrictEqual(result.additionalCertificates, [])
  const key = result.privateKey
  assert.equal(key.asymmetricKeyType, 'rsa')
  assert.equal(key.asymmetricKeyDetails.modulusLength, 2048)
  const pub = c.createPublicKey(key)
  assert.ok(result.certificate.checkPrivateKey(key))
  assert.ok(result.certificate.publicKey.equals(pub))
  assert.ok(result.certificate.verify(pub))
  assert.ok(result.certificate.checkIssued(result.certificate))
  assert.equal(pub.export({ type: 'spki', format: 'der' }).toString('base64'), spki)
  assert.ok(pub.equals(c.createPublicKey({ format: 'jwk', key: pub.export({ format: 'jwk' }) })))
  assert.ok(key.equals(c.createPrivateKey({ format: 'jwk', key: key.export({ format: 'jwk' }) })))
  assert.ok(key.equals(c.createPrivateKey(key.export({ type: 'pkcs8', format: 'pem' }))))
  const input = Buffer.from('sample')
  const signature = c.sign('sha256', input, key)
  assert.equal(c.verify('sha256', input, pub, signature), true)
  assert.equal(c.verify('sha256', Buffer.from('different'), pub, signature), false)
  const recovered = c.privateDecrypt({ key, oaepHash: 'sha256' }, Buffer.from(encrypted, 'base64'))
  assert.deepStrictEqual(recovered, input)
  const label = Buffer.from('checked')
  const output = c.publicEncrypt({ key: pub, oaepHash: 'sha256', oaepLabel: label }, input)
  assert.deepStrictEqual(c.privateDecrypt({ key, oaepHash: 'sha256', oaepLabel: label }, output), input)
  const extra = {}
  for (const oaepHash of ['sha224', 'sha512-256', 'sha3-256', 'blake2b512', 'sm3']) {
    const sealed = c.publicEncrypt({ key: pub, oaepHash }, input)
    const other = additionalDigests ? Buffer.from(additionalDigests[oaepHash], 'base64') : sealed
    assert.deepStrictEqual(c.privateDecrypt({ key, oaepHash }, other), input)
    extra[oaepHash] = sealed.toString('base64')
  }
  const signed = c.privateEncrypt(key, input)
  assert.deepStrictEqual(c.publicDecrypt(pub, signed), input)
  const digest = data => c.createHash('sha256').update(data).digest('hex')
  if (kem) assert.equal(digest(c.decapsulate(key, Buffer.from(kem.ciphertext, 'base64'))), kem.expected)
  const { sharedKey, ciphertext } = c.encapsulate(pub)
  assert.equal(sharedKey.length, 256)
  assert.equal(ciphertext.length, 256)
  assert.deepStrictEqual(c.decapsulate(key, ciphertext), sharedKey)
  assert.throws(() => c.decapsulate(key, Buffer.alloc(1)), { code: 'ERR_CRYPTO_OPERATION_FAILED' })
  assert.throws(() => c.parsePKCS12(bytes, { passphrase: 'incorrect' }), { code: 'ERR_OSSL_PKCS12_MAC_VERIFY_FAILURE' })
  assert.throws(() => c.parsePKCS12(bytes, { passphrase: 'invalid\0' }), { code: 'ERR_INVALID_ARG_VALUE' })
  return {
    output: output.toString('base64'), signed: signed.toString('base64'), extra,
    kem: { ciphertext: ciphertext.toString('base64'), expected: digest(sharedKey) },
  }
}
