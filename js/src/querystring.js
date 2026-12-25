function unescapeBuffer(value, decodeSpaces) {
  const text = decodeSpaces ? value.replace(/\+/g, ' ') : value
  // Node 的原始字节接口保留每个未转义码元的低八位，不先把整串转成 UTF-8。
  const decoded = text.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  return Buffer.from(decoded, 'latin1')
}

function unescape(value, decodeSpaces) {
  try {
    return decodeURIComponent(value)
  } catch {
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(querystring.unescapeBuffer(value, decodeSpaces))
  }
}

function escape(value) {
  const text = typeof value === 'object' ? String(value) : value + ''
  // Node 24 的查询串编码器遇到代理项时会消费紧随其后的一个码元，末尾缺失才报错。
  if (!/[\ud800-\udfff]/.test(text)) return encodeURIComponent(text)
  const paired = text.replace(/[\ud800-\udfff][\s\S]?/g, pair => {
    if (pair.length === 1) throw Object.assign(new URIError('URI malformed'), { code: 'ERR_INVALID_URI' })
    return String.fromCodePoint(0x10000 + ((pair.charCodeAt(0) & 1023) << 10) + (pair.charCodeAt(1) & 1023))
  })
  return encodeURIComponent(paired)
}

function parse(text, sep, eq, options) {
  const out = Object.create(null)
  if (typeof text !== 'string' || !text) return out
  const limit = typeof options?.maxKeys === 'number' ? options.maxKeys : 1000
  const separator = String(eq || '=')
  const decoder = typeof options?.decodeURIComponent === 'function' ? options.decodeURIComponent : querystring.unescape
  const custom = decoder !== unescape
  const decode = part => {
    if (!part) return ''
    const raw = part.replace(/\+/g, custom ? '%20' : ' ')
    if (!custom && !/%[\da-f]{2}/i.test(raw)) return raw
    try {
      return decoder(raw)
    } catch {
      return querystring.unescape(raw, true)
    }
  }
  const maximum = Number.isInteger(limit) && limit > 0 && limit <= text.length ? limit : undefined
  for (const pair of text.split(String(sep || '&'), maximum)) {
    if (!pair) continue
    const at = pair.indexOf(separator)
    const key = decode(at < 0 ? pair : pair.slice(0, at))
    const value = at < 0 ? '' : decode(pair.slice(at + separator.length))
    if (!Object.hasOwn(out, key)) out[key] = value
    else if (Array.isArray(out[key])) out[key].push(value)
    else out[key] = [out[key], value]
  }
  return out
}

function stringify(input, sep, eq, options) {
  if (!input || typeof input !== 'object') return ''
  const encode = typeof options?.encodeURIComponent === 'function' ? options.encodeURIComponent : querystring.escape
  const pairs = []
  for (const name of Object.keys(input)) {
    const raw = input[name]
    const key = encode(name) + (eq || '=')
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      const scalar = ['string', 'boolean', 'bigint'].includes(typeof value) || Number.isFinite(value)
      pairs.push(key + encode(scalar ? String(value) : ''))
    }
  }
  return pairs.join(sep || '&')
}

export const querystring = {
  parse, decode: parse, stringify, encode: stringify,
  escape, unescape, unescapeBuffer,
}
