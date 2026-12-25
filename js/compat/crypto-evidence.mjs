function paths(prefix, type, names) {
  return Object.fromEntries(names.trim().split(/\s+/).map(name => ['node:crypto.' + prefix + name, type]))
}

// 对两个构造器分别执行同一组流操作。静态方法和实例 compose 使用不同接收者。
function streams(type) {
  const prefix = type + '.'
  return {
    ...paths(prefix, 'constructor', 'Stream Readable Writable Duplex Transform PassThrough'),
    ...paths(prefix, 'call', 'toWeb isDisturbed isErrored isReadable pipeline addAbortSignal finished destroy compose'),
    ...paths(prefix, 'call', 'prototype.compose'),
  }
}

export const cryptoEvidence = {
  'parity-crypto-roundtrip': {
    ...paths('', 'call', `
      checkPrime checkPrimeSync generatePrimeSync randomFillSync scrypt scryptSync
      generateKeyPairSync sign verify createCipheriv createDecipheriv
      getDiffieHellman createDiffieHellman createECDH
    `),
    ...paths('Cipheriv.prototype.', 'call', 'setAAD update final getAuthTag'),
    ...paths('Decipheriv.prototype.', 'call', 'setAutoPadding setAAD setAuthTag update final'),
    ...paths('DiffieHellman.prototype.', 'call', 'getGenerator generateKeys computeSecret getPublicKey getPrivateKey setPrivateKey setPublicKey'),
    ...paths('DiffieHellmanGroup.prototype.', 'call', 'getPrime getGenerator generateKeys computeSecret getPublicKey getPrivateKey'),
    ...paths('ECDH.prototype.', 'call', 'generateKeys computeSecret getPublicKey getPrivateKey setPublicKey setPrivateKey'),
  },
  'parity-crypto-inherited-streams': {
    ...streams('Cipheriv'),
    ...streams('Decipheriv'),
    ...paths('', 'call', 'createHash createHmac createCipheriv createDecipheriv'),
    ...paths('Hash.prototype.', 'call', 'compose update digest'),
    ...paths('Hmac.prototype.', 'call', 'compose update digest'),
  },
}
