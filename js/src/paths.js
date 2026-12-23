import path from 'path-browserify'
import { win32 } from 'path-browserify-win32'
import legacyUrl from '@jspm/core/nodelibs/url'
import util from '@jspm/core/nodelibs/util'
import { URL, URLSearchParams } from 'whatwg-url'
import { URLPattern } from 'urlpattern-polyfill/urlpattern'
import tr46 from 'tr46'
import picomatch from 'picomatch/posix.js'
import { querystring } from './querystring'

function invalid(name, expected, value) {
  const received = value == null ? String(value) : 'type ' + typeof value + ' (' + util.inspect(value) + ')'
  const error = new TypeError('The "' + name + '" argument must be of type ' + expected + '. Received ' + received)
  error.code = 'ERR_INVALID_ARG_TYPE'
  return error
}

path.win32 = win32
win32.posix = path
path.toNamespacedPath = path._makeLong
for (const api of [path, win32]) {
  api.matchesGlob = (value, pattern) => {
    if (typeof value !== 'string') throw invalid('path', 'string', value)
    if (typeof pattern !== 'string') throw invalid('pattern', 'string', pattern)
    const windows = api === win32
    const normalize = text => windows ? text.replaceAll('\\', '/') : text
    if (!value) return !pattern || pattern === '**'
    if (!pattern) return false
    return picomatch(normalize(pattern), { nonegate: true, nocase: windows })(normalize(value))
  }
  const format = api.format
  api.format = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('pathObject', 'object', value)
    const ext = value.ext
    return format(ext && !ext.startsWith('.') ? { ...value, ext: '.' + ext } : value)
  }
  for (const key of ['parse', 'normalize', 'join', 'resolve', 'relative', 'dirname', 'extname', 'isAbsolute']) {
    const original = api[key]
    api[key] = (...args) => {
      try {
        return original(...args)
      } catch (error) {
        if (error instanceof TypeError) error.code ??= 'ERR_INVALID_ARG_TYPE'
        throw error
      }
    }
  }
}

function filePath(input) {
  if (typeof input !== 'string' && !(input instanceof URL)) {
    throw invalid('path', 'string or an instance of URL', input)
  }
  let url
  try {
    url = new URL(input)
  } catch {
    throw Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input })
  }
  if (url.protocol !== 'file:') {
    throw Object.assign(new TypeError('The URL must be of scheme file'), { code: 'ERR_INVALID_URL_SCHEME' })
  }
  if (url.hostname) throw Object.assign(new TypeError('Invalid file URL host'), { code: 'ERR_INVALID_FILE_URL_HOST' })
  if (/%2f/i.test(url.pathname)) throw Object.assign(new TypeError('Encoded path separator'), { code: 'ERR_INVALID_FILE_URL_PATH' })
  return url.pathname
}

const url = {
  ...legacyUrl, URL, URLSearchParams, URLPattern,
  fileURLToPath: input => decodeURIComponent(filePath(input)),
  fileURLToPathBuffer: input => querystring.unescapeBuffer(filePath(input)),
  urlToHttpOptions(input) {
    const { protocol, hostname, hash, search, pathname, href, port, username, password } = input
    const out = Object.assign(Object.create(null), {
      protocol, hostname: hostname.replace(/^\[|\]$/g, ''), hash, search, pathname,
      path: pathname + search, href,
    })
    if (port) out.port = Number(port)
    if (username || password) out.auth = decodeURIComponent(username) + ':' + decodeURIComponent(password)
    return out
  },
  domainToUnicode(domain) {
    const ascii = url.domainToASCII(domain)
    return ascii.startsWith('[') ? ascii : tr46.toUnicode(ascii).domain
  },
  pathToFileURL(input) {
    if (typeof input !== 'string') throw invalid('path', 'string', input)
    return legacyUrl.pathToFileURL(input)
  },
  domainToASCII(domain) {
    try {
      return new URL('http://' + domain).hostname
    } catch {
      return ''
    }
  },
}

export const pathModules = { path, 'path/posix': path, 'path/win32': win32, url }
