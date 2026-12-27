const assert = require('node:assert/strict')
const { supports } = SubtleCrypto

// 本运行库的 WebCrypto 支持范围以对应入口的参数要求为准。
for (const [operation, algorithm] of [
  ['digest', 'SHA3-256'],
  ['generateKey', { name: 'AES-CBC', length: 128 }],
  ['generateKey', { name: 'HMAC', hash: 'SHA-256', length: 7 }],
  ['encrypt', { name: 'AES-GCM', iv: new Uint8Array(7) }],
  ['encrypt', { name: 'AES-GCM', iv: new Uint8Array(12), tagLength: 96 }],
  ['importKey', 'X448'],
  ['sign', 'Ed448'],
  ['verify', { name: 'RSA-PSS', saltLength: 32 }],
]) assert.equal(supports(operation, algorithm), false, operation)
'ok'
