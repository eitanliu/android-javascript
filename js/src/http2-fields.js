import { invalidArgumentType } from './platform-operations'

const connectionFields = new Set(['connection', 'proxy-connection', 'keep-alive', 'upgrade', 'transfer-encoding', 'http2-settings'])
const requestFields = new Set([':method', ':scheme', ':authority', ':path', ':protocol'])
const single = new Set([
  'access-control-allow-credentials', 'access-control-max-age', 'access-control-request-method', 'age',
  'authorization', 'content-encoding', 'content-language', 'content-length', 'content-location', 'content-md5',
  'content-range', 'content-type', 'date', 'dnt', 'etag', 'expires', 'from', 'host', 'if-match',
  'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since', 'last-modified', 'location',
  'max-forwards', 'proxy-authorization', 'range', 'referer', 'retry-after', 'tk', 'upgrade-insecure-requests',
  'user-agent', 'x-content-type-options',
])

export function h2Error(code, message, Type = Error) {
  return Object.assign(new Type(message), { code })
}

function validate(name, value, kind) {
  if (name.startsWith(':')) {
    if (kind === 'request' ? !requestFields.has(name) : kind !== 'response' || name !== ':status') {
      throw h2Error('ERR_HTTP2_INVALID_PSEUDOHEADER', '"' + name + '" is an invalid pseudoheader or is used incorrectly', TypeError)
    }
  } else if (!/^[!#$%&'*+.^_\x60a-z|~0-9-]+$/.test(name)) {
    throw h2Error('ERR_INVALID_HTTP_TOKEN', 'Header name must be a valid HTTP token ["' + name + '"]', TypeError)
  }
  if (/[\0\r\n]/.test(value)) throw h2Error('ERR_INVALID_CHAR', 'Invalid character in header ' + name, TypeError)
  if (connectionFields.has(name) || name === 'te' && value !== 'trailers') {
    throw h2Error('ERR_HTTP2_INVALID_CONNECTION_HEADERS', 'HTTP/1 Connection specific headers are forbidden: "' + name + '"', TypeError)
  }
}

function checkRequest(headers) {
  if (!headers[':method']) throw h2Error('ERR_HTTP2_INVALID_HEADER_VALUE', 'Missing :method')
  if (headers[':method'] === 'CONNECT' && !headers[':protocol']) {
    if (!headers[':authority']) throw h2Error('ERR_HTTP2_CONNECT_AUTHORITY', ':authority header is required for CONNECT requests')
    if (headers[':scheme'] !== undefined) throw h2Error('ERR_HTTP2_CONNECT_SCHEME', 'The :scheme header is forbidden for CONNECT requests')
    if (headers[':path'] !== undefined) throw h2Error('ERR_HTTP2_CONNECT_PATH', 'The :path header is forbidden for CONNECT requests')
  } else if (!headers[':scheme'] || !headers[':path']) {
    throw h2Error('ERR_HTTP2_INVALID_HEADER_VALUE', 'Missing :scheme or :path')
  }
}

// 伪头始终先编码。保留原始重复项，避免把多个 Set-Cookie 拼成单个字段。
export function outgoingFields(input, kind, sensitive, defaults = {}, strict = true) {
  const headers = Object.create(null)
  function append(key, value) {
    if (value === undefined || key === '' || Array.isArray(value) && !value.length) return
    const name = key.toLowerCase()
    const present = Object.hasOwn(headers, name)
    if (strict && (name.startsWith(':') || single.has(name)) &&
        (present || Array.isArray(value) && value.length > 1)) {
      throw h2Error('ERR_HTTP2_HEADER_SINGLE_VALUE', 'Header field "' + name + '" must only have a single value', TypeError)
    }
    headers[name] = present ? [headers[name], value].flat() : value
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i += 2) append(input[i], input[i + 1])
  } else {
    if (!input || typeof input !== 'object') invalidArgumentType('headers', 'of type object', input)
    for (const [name, value] of Object.entries(input)) append(name, value)
  }
  if (kind === 'request') {
    headers[':method'] ??= 'GET'
    if (headers[':method'] !== 'CONNECT' || headers[':protocol']) {
      if (headers.host === undefined) headers[':authority'] ??= defaults.authority
      headers[':scheme'] ??= defaults.scheme
      headers[':path'] ??= '/'
    }
    checkRequest(headers)
  } else if (kind === 'response') {
    headers[':status'] = Number(headers[':status'] ?? 200)
    const status = headers[':status']
    if (!Number.isInteger(status) || status < 100 || status > 599 || status === 101) {
      throw h2Error('ERR_HTTP2_STATUS_INVALID', 'Invalid status code: ' + status, RangeError)
    }
    if (defaults.sendDate && headers.date === undefined) headers.date = new Date().toUTCString()
  }
  const pseudo = []
  const regular = []
  for (const [name, value] of Object.entries(headers)) {
    const values = Array.isArray(value) ? value : [value]
    const special = name.startsWith(':')
    for (const item of values) {
      const text = String(item)
      if (/[^\x00-\xff]/.test(text)) {
        throw h2Error('ERR_HTTP2_INVALID_HEADER_VALUE', 'Expected a byte string for HTTP/2 headers', TypeError)
      }
      validate(name, text, kind)
      const target = special ? pseudo : regular
      target.push([name, text])
    }
  }
  const hidden = input[sensitive]
  return { headers, pairs: pseudo.concat(regular), sensitive: hidden?.length ? hidden.map(key => key.toLowerCase()) : [] }
}

export function incomingFields(pairs, kind, sensitive) {
  const headers = Object.create(null)
  let regular = false
  const raw = []
  for (const [name, value] of pairs) {
    validate(name, value, kind)
    const pseudo = name.startsWith(':')
    if (pseudo && regular || (pseudo || name === 'content-length') && Object.hasOwn(headers, name)) {
      throw h2Error('ERR_HTTP2_STREAM_ERROR', 'Misplaced or duplicate HTTP/2 header ' + name)
    }
    if (!pseudo) regular = true
    raw.push(name, value)
    if (name === ':status') headers[name] = Number(value)
    else if (name === 'set-cookie') (headers[name] ??= []).push(value)
    else if (headers[name] === undefined) headers[name] = value
    else if (!single.has(name)) headers[name] += (name === 'cookie' ? '; ' : ', ') + value
  }
  if (kind === 'request') {
    checkRequest(headers)
    if (headers[':protocol'] !== undefined && headers[':method'] !== 'CONNECT') {
      throw h2Error('ERR_HTTP2_STREAM_ERROR', 'Unexpected :protocol outside CONNECT')
    }
  }
  if (kind === 'response' && !(headers[':status'] >= 100 && headers[':status'] <= 599)) {
    throw h2Error('ERR_HTTP2_STREAM_ERROR', 'Missing or invalid HTTP/2 status')
  }
  if (headers['content-length'] !== undefined && !/^[0-9]+$/.test(headers['content-length'])) {
    throw h2Error('ERR_HTTP2_STREAM_ERROR', 'Invalid HTTP/2 content length')
  }
  headers[sensitive] = pairs.sensitive ?? []
  return { headers, raw }
}
