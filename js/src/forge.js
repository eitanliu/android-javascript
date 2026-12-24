let entropy
let provider

export function setEntropy(randomBytes) {
  entropy = randomBytes
}

export function library() {
  if (!provider) {
    const forge = require('node-forge/lib/forge')
    require('node-forge/lib/pki')
    require('node-forge/lib/kem')
    require('node-forge/lib/aes')
    require('node-forge/lib/sha256')
    require('node-forge/lib/sha512')
    forge.random.getBytesSync = length => entropy(length).toString('latin1')
    provider = forge
  }
  return provider
}
