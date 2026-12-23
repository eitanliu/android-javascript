function unescapeBuffer(value, decodeSpaces = false) {
  const text = decodeSpaces ? value.replace(/\+/g, ' ') : value
  const bytes = Buffer.from(text)
  let end = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 37 && i + 2 < bytes.length) {
      const hex = String.fromCharCode(bytes[i + 1], bytes[i + 2])
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        bytes[end++] = parseInt(hex, 16)
        i += 2
        continue
      }
    }
    bytes[end++] = bytes[i]
  }
  return bytes.subarray(0, end)
}

function unescape(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return new TextDecoder().decode(unescapeBuffer(value))
  }
}

function parse(text, sep, eq, options = {}) {
  const out = Object.create(null)
  if (typeof text !== 'string' || !text) return out
  const limit = options?.maxKeys ?? 1000
  const separator = eq || '='
  const decode = part => {
    if (typeof options?.decodeURIComponent === 'function') {
      try {
        return options.decodeURIComponent(part.replace(/\+/g, '%20'))
      } catch {
        // 自定义解码器失败时，保留能正常解码的部分。
      }
    }
    return unescape(part.replace(/\+/g, ' '))
  }
  for (const pair of text.split(sep || '&', limit > 0 ? limit : undefined)) {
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

function stringify(input, sep, eq, options = {}) {
  if (!input || typeof input !== 'object') return ''
  const escape = options?.encodeURIComponent ?? encodeURIComponent
  const pairs = []
  for (const [name, raw] of Object.entries(input)) {
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      const scalar = ['string', 'boolean', 'bigint'].includes(typeof value) || Number.isFinite(value)
      pairs.push(escape(name) + (eq || '=') + escape(scalar ? String(value) : ''))
    }
  }
  return pairs.join(sep || '&')
}

export const querystring = {
  parse, decode: parse, stringify, encode: stringify,
  escape: encodeURIComponent, unescape, unescapeBuffer,
}
