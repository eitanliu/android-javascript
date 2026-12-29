// 连接池按 TLS 选项区分复用范围。对象只在本会话内分配身份，数组的每个成员保留类型和长度。
const identities = new WeakMap()
let nextIdentity = 1

function series(items, encode) {
  let result = 'a' + items.length
  for (const item of items) {
    const value = encode(item)
    result += ':' + value.length + ':' + value
  }
  return result
}

function option(value) {
  if (value === undefined) return ''
  if (value === null) return 'n'
  if (Array.isArray(value)) return series(value, option)
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    return 'v' + bytes.length + ':' + bytes.toString('base64')
  }
  const type = typeof value
  if (type === 'object' || type === 'function') {
    if (!identities.has(value)) identities.set(value, nextIdentity++)
    return 'o' + identities.get(value)
  }
  const text = String(value)
  return type[0] + text.length + ':' + text
}

function material(value, passphrase, field) {
  if (!value) return ''
  if (!Array.isArray(value)) return option(value) + ':' + option(passphrase)
  return series(value, entry => {
    let raw = entry
    let pass = passphrase
    if (entry !== null && typeof entry === 'object' && !ArrayBuffer.isView(entry)) {
      if (field === 'buf') {
        raw = entry.buf || entry
        pass = entry.passphrase || passphrase
      } else {
        if (entry.pem !== undefined) raw = entry.pem
        if (entry.passphrase !== undefined) pass = entry.passphrase
      }
    }
    return option(raw) + ':' + option(pass)
  })
}

// 顺序与 Agent.getName 的公开返回值一致；显式 false 和 0 不能与未提供的策略混用。
export function securePoolName(base, settings) {
  const present = value => value ? option(value) : ''
  return [
    base, present(settings.ca), present(settings.cert), settings.clientCertEngine || '', settings.ciphers || '',
    material(settings.key, settings.passphrase, 'pem'), material(settings.pfx, settings.passphrase, 'buf'),
    settings.rejectUnauthorized, settings.servername !== settings.host ? settings.servername || '' : '',
    settings.minVersion || '', settings.maxVersion || '', settings.secureProtocol || '', present(settings.crl),
    settings.honorCipherOrder, settings.ecdhCurve || '', settings.dhparam || '', settings.secureOptions,
    settings.sessionIdContext || '', settings.sigalgs ? JSON.stringify(settings.sigalgs) : '',
    settings.privateKeyIdentifier || '', settings.privateKeyEngine || '', present(settings.secureContext),
    option(settings.allowPartialTrustChain), present(settings.ALPNProtocols), present(settings.certificateCompression),
    option(settings.minDHSize), present(settings.pskCallback), option(settings.requestOCSP), present(settings.session),
  ].join(':')
}
