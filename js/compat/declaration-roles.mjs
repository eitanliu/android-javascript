// 锁定版 Web Crypto 文档使用 Class 标题描述字典。字段按 webcrypto.md 和 @types/node/crypto.d.ts
// 的 webcrypto 接口逐条核对，问号只表示声明中的可选字段。新标题和未知成员继续留待核对。
const dictionaries = new Map()
function dictionary(category, name, fields, route) {
  const path = 'node:crypto.' + name
  dictionaries.set(path, { category, route })
  for (const field of fields.split(' ')) {
    const optional = field.endsWith('?')
    const key = optional ? field.slice(0, -1) : field
    dictionaries.set(path + '.prototype.' + key, { category, route, ...(optional ? { optional } : {}) })
  }
}

const inputs = {
  Algorithm: 'name',
  AeadParams: 'name iv additionalData? tagLength',
  AesCbcParams: 'name iv',
  AesCtrParams: 'name counter length',
  AesDerivedKeyParams: 'name length',
  AesKeyGenParams: 'name length',
  Argon2Params: 'name associatedData? memory nonce parallelism passes secretValue? version?',
  CShakeParams: 'name customization? functionName? outputLength',
  ContextParams: 'name context?',
  EcKeyGenParams: 'name namedCurve',
  EcKeyImportParams: 'name namedCurve',
  EcdhKeyDeriveParams: 'name public',
  EcdsaParams: 'name hash',
  HkdfParams: 'name hash info salt',
  HmacImportParams: 'name hash length?',
  HmacKeyGenParams: 'name hash length?',
  KangarooTwelveParams: 'name customization? outputLength',
  KmacImportParams: 'name length?',
  KmacKeyGenParams: 'name length?',
  KmacParams: 'algorithm customization? outputLength',
  Pbkdf2Params: 'name hash iterations salt',
  RsaHashedImportParams: 'name hash',
  RsaHashedKeyGenParams: 'name hash modulusLength publicExponent',
  RsaOaepParams: 'name label?',
  RsaPssParams: 'name saltLength',
  TurboShakeParams: 'name domainSeparation? outputLength',
}
for (const [name, fields] of Object.entries(inputs)) {
  dictionary('argumentDictionary', name, fields, 'SubtleCrypto 调用参数')
}
// 保留原文档字段，不能把类型声明继承来的 name 记录成对 algorithm 的实测。
dictionaries.get('node:crypto.KmacParams.prototype.algorithm').route = '文档写作 algorithm，类型声明从 Algorithm 继承 name'

const descriptions = {
  KeyAlgorithm: 'name',
  AesKeyAlgorithm: 'name length',
  EcKeyAlgorithm: 'name namedCurve',
  HmacKeyAlgorithm: 'name hash length',
  KmacKeyAlgorithm: 'name length',
  RsaHashedKeyAlgorithm: 'name hash modulusLength publicExponent',
}
for (const [name, fields] of Object.entries(descriptions)) {
  dictionary('resultDictionary', name, fields, 'CryptoKey.algorithm')
}
dictionary('resultDictionary', 'CryptoKeyPair', 'publicKey privateKey', 'subtle.generateKey() 返回值')
dictionary('resultDictionary', 'EncapsulatedBits', 'ciphertext sharedKey', 'subtle.encapsulateBits() 返回值')
dictionary('resultDictionary', 'EncapsulatedKey', 'ciphertext sharedKey', 'subtle.encapsulateKey() 返回值')

const instances = new Map([
  ['node:crypto.Mac', 'crypto.createMac()'],
  ['node:crypto.Mac.prototype.update', 'crypto.createMac() 返回对象'],
  ['node:crypto.Mac.prototype.final', 'crypto.createMac() 返回对象'],
  ['node:crypto.KeyObject.prototype.export', 'SecretKeyObject、PublicKeyObject 或 PrivateKeyObject 实例'],
  ['node:crypto.KeyObject.prototype.symmetricKeySize', 'SecretKeyObject 实例'],
  ['node:crypto.KeyObject.prototype.asymmetricKeyType', '非对称 KeyObject 实例'],
  ['node:crypto.KeyObject.prototype.asymmetricKeyDetails', '非对称 KeyObject 实例'],
  ['node:crypto.DiffieHellman.prototype.verifyError', 'DiffieHellman 自有属性'],
  ['node:crypto.DiffieHellmanGroup.prototype.verifyError', 'DiffieHellmanGroup 自有属性'],
])

export function declarationRole(id, declaration, modules = {}) {
  // TypeScript 的全局符号表含带引号的环境模块名。核对声明来源、导入类型和模块表，避免误归真实全局。
  const literal = /^global\."((?:node:)?[a-z0-9_/]+)"$/.exec(id)?.[1]
  if (literal && declaration.kind === 'property' && declaration.type === 'typeof import(' + JSON.stringify(literal) + ')' &&
      declaration.sources?.length && declaration.sources.every(source => source.startsWith('@types/node/'))) {
    const module = literal.startsWith('node:') ? literal : 'node:' + literal
    if (Object.hasOwn(modules, module)) {
      return { category: 'ambientModule', route: '@types/node 中的 ' + module + ' 模块声明，不在 globalThis 上创建该属性' }
    }
  }
  if ((id === 'node:child_process.spawn.detached' || id === 'node:child_process.spawn.stdio') &&
      declaration.kind === 'property' && declaration.sources?.includes('doc/api/child_process.md')) {
    return { category: 'argumentDictionary', route: 'spawn() 的 options.' + id.split('.').at(-1), optional: true }
  }
  if (declaration.sources?.includes('doc/api/webcrypto.md')) {
    const expected = id.includes('.prototype.') ? 'property' : 'class'
    if (declaration.kind === expected && dictionaries.has(id)) return { ...dictionaries.get(id) }
  }
  if (instances.has(id)) return { category: 'factoryCandidate', route: instances.get(id) }
}

// 这些接口的公开构造器由 web-globals/crypto.d.ts 声明，模块文档中的同名标题没有独立顶层导出。
export function cryptoDestination(id) {
  if (/^node:crypto\.(?:Crypto|CryptoKey|SubtleCrypto)(?:$|\.prototype\.)/.test(id) ||
      id === 'node:crypto.SubtleCrypto.supports') return 'global.' + id.slice('node:crypto.'.length)
}
