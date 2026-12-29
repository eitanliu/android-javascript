import assert from 'node:assert/strict'
import test from 'node:test'
import { declarationReport } from '../declarations.mjs'

const web = kind => ({ kind, sources: ['doc/api/webcrypto.md'] })
const record = web('class')
const field = web('property')

// 只读取声明资料，不执行任何密码操作。同名后缀、新方法和来源不同的标题不能套用字典归类。
test('declarationsDistinguishInputsResultsAndMethods', () => {
  const declarations = {
    AeadParams: record, 'AeadParams.prototype.additionalData': field, 'AeadParams.prototype.iv': field,
    'AeadParams.prototype.newField': field, 'AeadParams.prototype.update': web('function'),
    'CryptoKeyPair.prototype.publicKey': field, EncapsulatedBits: record, 'AesKeyAlgorithm.prototype.name': field,
    'KmacParams.prototype.algorithm': field, 'SubtleCrypto.supports': web('function'),
    'Crypto.prototype.randomUUID': web('function'), 'CryptoKey.prototype.algorithm': field,
    'Mac.prototype.update': { kind: 'function', sources: ['doc/api/crypto.md'] },
    OtherParams: record, AesCtrParams: { kind: 'class', sources: ['@types/node/crypto.d.ts'] },
  }
  const apis = Object.fromEntries(Object.entries(declarations).map(([id, declaration]) => ['node:crypto.' + id, declaration]))
  const data = declarationReport({ metadata: {}, apis: {}, tests: [] }, { apis })
  const find = name => data.rows.find(row => row.id === 'node:crypto.' + name)
  assert.equal(data.summary.byCategory.argumentDictionary, 4)
  assert.equal(data.summary.byCategory.resultDictionary, 3)
  assert.equal(data.summary.byOutcome.dataShape, 7)
  assert.equal(find('AeadParams.prototype.additionalData').role.optional, true)
  assert.equal(find('AeadParams.prototype.iv').role.optional, undefined)
  assert.equal(find('AesKeyAlgorithm.prototype.name').role.route, 'CryptoKey.algorithm')
  assert.match(find('KmacParams.prototype.algorithm').role.route, /algorithm.*name/)
  assert.equal(find('OtherParams').category, 'unresolved')
  assert.equal(find('AesCtrParams').category, 'typeDeclaration')
  assert.equal(find('AeadParams.prototype.newField').category, 'instance')
  assert.equal(find('AeadParams.prototype.update').category, 'instance')
  assert.equal(find('Mac.prototype.update').category, 'factoryCandidate')
  for (const name of ['SubtleCrypto.supports', 'Crypto.prototype.randomUUID', 'CryptoKey.prototype.algorithm']) {
    assert.equal(find(name).crossPath.id, 'global.' + name)
    assert.equal(find(name).outcome, 'pending')
  }
})

// net 文档里的同名二级标题列出重载。只关联已验证的实际路径，不给重复标题增加调用证据。
test('netOverloadHeadingsKeepTheirOwnEvidenceEmpty', () => {
  for (const name of ['connect', 'createConnection']) {
    const target = 'node:net.' + name
    const duplicate = target + '.' + name
    const sample = {
      id: 'net', apis: [target], verifiedApis: [target], verificationTypes: { [target]: 'call' },
      status: 'PASS', reference: { status: 'pass' }, target: { status: 'pass' },
    }
    const sources = { apis: { [duplicate]: { kind: 'function', sources: ['doc/api/net.md'] } } }
    const data = declarationReport({ metadata: {}, apis: {}, tests: [sample] }, sources)
    const [row] = data.rows
    assert.equal(row.crossPath.id, target)
    assert.equal(row.crossPath.outcome, 'operation')
    assert.equal(row.outcome, 'pending')
  }
})
