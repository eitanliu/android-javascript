const crypto = require('node:crypto')
const forge = require('node-forge')

// 生成标准签名请求，写入测试 APK 的数据只包含公钥、挑战和签名。
function request() {
  const rsa = signed('rsa', { modulusLength: 2048 }, 'sha256', '1.2.840.113549.1.1.11')
  return {
    ...rsa,
    additionalRequests: [
      signed('ec', { namedCurve: 'prime256v1' }, 'sha256', '1.2.840.10045.4.3.2'),
      signed('ec', { namedCurve: 'secp384r1' }, 'sha384', '1.2.840.10045.4.3.3'),
      signed('ec', { namedCurve: 'secp521r1' }, 'sha512', '1.2.840.10045.4.3.4'),
      signed('ed25519', {}, null, '1.3.101.112'),
    ],
  }
}

function signed(type, options, hash, oid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync(type, options)
  const pem = publicKey.export({ format: 'pem', type: 'spki' })
  const { asn1 } = forge
  const raw = publicKey.export({ format: 'der', type: 'spki' })
  const create = (type, data) => asn1.create(asn1.Class.UNIVERSAL, type, Array.isArray(data), data)
  const sequence = data => create(asn1.Type.SEQUENCE, data)
  const content = sequence([
    asn1.fromDer(raw.toString('latin1'), { strict: true, decodeBitStrings: false }),
    create(asn1.Type.IA5STRING, 'android-fixture'),
  ])
  const descriptors = [create(asn1.Type.OID, asn1.oidToDer(oid).getBytes())]
  if (type === 'rsa') descriptors.push(create(asn1.Type.NULL, ''))
  const signature = crypto.sign(hash, Buffer.from(asn1.toDer(content).getBytes(), 'latin1'), privateKey)
  const packet = sequence([content, sequence(descriptors), create(asn1.Type.BITSTRING, '\0' + signature.toString('latin1'))])
  const spkac = Buffer.from(asn1.toDer(packet).getBytes(), 'latin1').toString('base64')
  if (!crypto.Certificate.verifySpkac(spkac)) throw new Error('Invalid test request')
  return { spkac, pem }
}

// 私钥只在本机测试进程内使用。
function bundle({ loopback = false } = {}) {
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
  if (loopback) cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '10.0.2.2' }] }])
  cert.sign(key, forge.md.sha256.create())
  const store = forge.pkcs12.toPkcs12Asn1(key, [cert], 'fixture', { algorithm: 'aes256' })
  const input = {
    bundle: Buffer.from(forge.asn1.toDer(store).getBytes(), 'latin1').toString('base64'),
    spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    encrypted: crypto.publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, Buffer.from('sample')).toString('base64'),
  }
  const { sharedKey, ciphertext } = crypto.encapsulate(publicKey)
  const digests = ['sha224', 'sha512-256', 'sha3-256', 'blake2b512', 'sm3']
  input.additionalDigests = Object.fromEntries(digests.map(oaepHash => [
    oaepHash, crypto.publicEncrypt({ key: publicKey, oaepHash }, Buffer.from('sample')).toString('base64'),
  ]))
  input.kem = {
    ciphertext: ciphertext.toString('base64'),
    expected: crypto.createHash('sha256').update(sharedKey).digest('hex'),
  }
  return { input, publicKey, privateKey }
}

module.exports = { request, bundle }
