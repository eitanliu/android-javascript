const crypto = require('node:crypto')
const forge = require('node-forge')

// 生成标准签名请求，写入测试 APK 的数据只包含公钥、挑战和签名。
function request() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = publicKey.export({ format: 'pem', type: 'spki' })
  const { asn1, pki } = forge
  const create = (type, data) => asn1.create(asn1.Class.UNIVERSAL, type, Array.isArray(data), data)
  const sequence = data => create(asn1.Type.SEQUENCE, data)
  const content = sequence([
    pki.publicKeyToAsn1(pki.publicKeyFromPem(pem)),
    create(asn1.Type.IA5STRING, 'android-fixture'),
  ])
  const algorithm = sequence([
    create(asn1.Type.OID, asn1.oidToDer(pki.oids.sha256WithRSAEncryption).getBytes()),
    create(asn1.Type.NULL, ''),
  ])
  const signature = crypto.sign('sha256', Buffer.from(asn1.toDer(content).getBytes(), 'latin1'), privateKey)
  const signed = sequence([content, algorithm, create(asn1.Type.BITSTRING, '\0' + signature.toString('latin1'))])
  const spkac = Buffer.from(asn1.toDer(signed).getBytes(), 'latin1').toString('base64')
  if (!crypto.Certificate.verifySpkac(spkac)) throw new Error('Invalid test request')
  return { spkac, pem }
}

// 私钥只在本机测试进程内使用。
function bundle() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const { pki } = forge
  const key = pki.privateKeyFromPem(privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const cert = pki.createCertificate()
  cert.publicKey = pki.setRsaPublicKey(key.n, key.e)
  cert.serialNumber = '01'
  cert.validity.notAfter = new Date(Date.now() + 86400000)
  const name = [{ name: 'commonName', value: 'fixture.test' }]
  cert.setSubject(name)
  cert.setIssuer(name)
  cert.sign(key, forge.md.sha256.create())
  const store = forge.pkcs12.toPkcs12Asn1(key, [cert], 'fixture', { algorithm: 'aes256' })
  const input = {
    bundle: Buffer.from(forge.asn1.toDer(store).getBytes(), 'latin1').toString('base64'),
    spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    encrypted: crypto.publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, Buffer.from('sample')).toString('base64'),
  }
  const { sharedKey, ciphertext } = crypto.encapsulate(publicKey)
  input.kem = {
    ciphertext: ciphertext.toString('base64'),
    expected: crypto.createHash('sha256').update(sharedKey).digest('hex'),
  }
  return { input, publicKey, privateKey }
}

module.exports = { request, bundle }
