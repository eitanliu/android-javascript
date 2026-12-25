import legacyUrl from '@jspm/core/nodelibs/url'
import tr46 from 'tr46'
import { invalidArgumentType } from './platform-operations'
import { querystring } from './querystring'

const { Url } = legacyUrl
const resolveRelative = Url.prototype.resolveObject
const hierarchical = new Set(['http:', 'https:', 'ftp:', 'file:', 'gopher:', 'ws:', 'wss:'])

// 旧式 URL 保留端口文本和非标准主机名，不能直接用 WHATWG URL 替代。
function authority(target, raw, input) {
  const text = raw.replace(/[\t\n\r]/g, '')
  const boundary = text.lastIndexOf('@')
  if (boundary >= 0) target.auth = decodeURIComponent(text.slice(0, boundary))
  const address = text.slice(boundary + 1)
  const host = /^[^ "'%;<>\\^\x60{|}]*/.exec(address)[0]
  let tail = address.slice(host.length)
  target.host = host
  target.parseHost()
  let name = target.hostname || ''
  const ipv6 = name.startsWith('[') && name.endsWith(']')
  if (!ipv6 && name.includes(':')) {
    const colon = name.indexOf(':')
    tail = '/' + name.slice(colon) + tail
    name = name.slice(0, colon)
  }
  if (name.length > 255) name = ''
  if (name) {
    name = name.toLowerCase()
    if (!ipv6 && /[^\x00-\x7f]/.test(name)) name = tr46.toASCII(name)
    const forbidden = ipv6 ? /[\0\t\n\r #%/<>?@\\^|]/ : /[\0\t\n\r #%/:<>?@[\\\]^|]/
    if (!name || forbidden.test(name)) {
      throw Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input })
    }
  }
  target.hostname = ipv6 ? name.slice(1, -1) : name
  target.host = name + (target.port ? ':' + target.port : '')
  return tail
}

Url.prototype.parse = function parse(input, parseQuery, forceHost) {
  if (typeof input !== 'string') invalidArgumentType('url', 'of type string', input)
  let text = input.replace(/^[\x00-\x20\u00a0\ufeff]+|[\x00-\x20\u00a0\ufeff]+$/g, '')
  const prefix = /^[^?#]*/.exec(text)[0]
  text = prefix.replaceAll('\\', '/') + text.slice(prefix.length)
  const simple = !forceHost && !text.includes('#') && !prefix.includes('@') && /^\/\/?(?!\/)[^?\s]*(?:\?[^\s]*)?$/.test(text)
  const protocol = /^[\da-z.+-]+:/i.exec(text)?.[0]
  if (protocol) {
    this.protocol = protocol.toLowerCase()
    text = text.slice(protocol.length)
  }
  if (!simple && this.protocol !== 'javascript:') {
    if (text.startsWith('//') && (forceHost || protocol || /^\/\/[^@/]+@[^@/]+/.test(text))) {
      this.slashes = true
      text = text.slice(2)
    }
    if (this.slashes || (protocol && !hierarchical.has(protocol))) {
      const raw = /^[^/?#]*/.exec(text)[0]
      text = authority(this, raw, input) + text.slice(raw.length)
      if (this.host.startsWith('[') && !text.startsWith('/')) text = '/' + text
    }
    text = text.replace(/[\t\n\r "'<>\\^\x60{|}]/g, char =>
      '%' + char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase())
  }
  const hash = text.indexOf('#')
  if (hash >= 0) {
    this.hash = text.slice(hash)
    text = text.slice(0, hash)
  }
  const query = text.indexOf('?')
  if (query >= 0) {
    this.search = text.slice(query)
    this.query = parseQuery ? querystring.parse(text.slice(query + 1)) : text.slice(query + 1)
    text = text.slice(0, query)
  } else if (parseQuery) {
    this.search = null
    this.query = Object.create(null)
  }
  if (text) this.pathname = text
  else if (this.hostname && hierarchical.has(this.protocol)) this.pathname = '/'
  this.path = ((this.pathname || '') + (this.search || '')) || null
  this.href = simple ? this.path : this.format()
  return this
}

Url.prototype.format = function format() {
  const protocol = this.protocol ? this.protocol.replace(/:?$/, ':') : ''
  let host = this.host || ''
  if (!host && this.hostname) {
    host = this.hostname
    if (host.includes(':') && !/^\[.*\]$/.test(host)) host = '[' + host + ']'
    if (this.port) host += ':' + this.port
  }
  if (host && this.auth) host = querystring.escape(this.auth).replaceAll('%3A', ':') + '@' + host
  let pathname = (this.pathname || '').replaceAll('?', '%3F').replaceAll('#', '%23')
  if (this.slashes || (host && hierarchical.has(protocol))) {
    host = '//' + host
    if (pathname && !pathname.startsWith('/')) pathname = '/' + pathname
  } else if (!host && protocol === 'file:') host = '//'
  let query = this.search || querystring.stringify(this.query)
  if (query && !query.startsWith('?')) query = '?' + query
  const hash = this.hash || ''
  return protocol + host + pathname + query.replaceAll('#', '%23') + (hash && !hash.startsWith('#') ? '#' : '') + hash
}

Url.prototype.resolveObject = function resolveObject(relative) {
  const target = typeof relative === 'string' ? legacyUrl.parse(relative, false, true) : relative
  // file: 切换协议时允许空主机；不能将路径首段提升为主机。
  if (target.protocol === 'file:' && this.protocol !== target.protocol && !target.host) {
    const file = Object.assign(new Url(), target, { host: '', slashes: target.slashes || this.slashes })
    file.href = file.format()
    return file
  }
  const { host, port, auth } = target
  const result = resolveRelative.call(this, target)
  if (host != null) {
    if (host !== this.host && auth == null) result.auth = null
    if (this.protocol === target.protocol && hierarchical.has(target.protocol)) result.port = port
    result.href = result.format()
  }
  return result
}

export { legacyUrl }
