import path from 'path-browserify'
import { win32 } from 'path-browserify-win32'
import { legacyUrl } from './legacy-url'
import { inspect } from 'node-inspect-extracted'
import { percentDecodeString } from 'whatwg-url'
import { URL, URLSearchParams, URLPattern } from './node-url'
import tr46 from 'tr46'
import picomatch from 'picomatch/posix.js'
import { invalidArgumentType } from './platform-operations'

const reserved = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/i
const normalizeWindows = win32.normalize
const joinWindows = win32.join

function reservedDevice(input) {
  const colon = input.indexOf(':')
  if (colon > 0 && reserved.test(input.slice(0, colon))) return input.slice(0, colon + 1)
}

// 处理相对路径时，折叠前面的目录不能使后续盘符成为新的根目录。
function normalizeWin32(value) {
  const namespace = /^[\\/]{2}[?.][\\/]/.test(value)
  const input = namespace ? value.slice(4) : value
  const device = reservedDevice(input)
  if (device) {
    const tail = input.slice(device.length).replaceAll('\\', '/')
    if (namespace) return '\\\\?\\' + device + path.normalize('/' + tail).replaceAll('/', '\\')
    const rest = tail.replace(/^\/+/, '')
    const suffix = !rest && tail ? '.\\' : path.normalize(rest).replaceAll('/', '\\')
    return '.\\' + device + suffix
  }
  const result = normalizeWindows(value)
  // Node 在没有冒号时以 -1 截取设备名，末尾多一个字符的名称也会加相对路径前缀。
  if (!value.includes(':') && reserved.test(value.slice(0, -1))) return '.\\' + result
  if (!/^(?:[\\/]|[a-z]:)/i.test(value) && value.includes(':') &&
      (/^[a-z]:/i.test(result) || /:(?:[\\/]|$)/.test(value))) {
    return '.\\' + result
  }
  return result
}

// 匹配时保留开头的 ./、末尾的点段和目录分隔符，不能直接用 path.normalize。
function globParts(text, windows, pattern = false) {
  const parts = text.split(/\/+/)
  if (windows && /^\/\/[^/]/.test(text)) parts.unshift('')
  const result = []
  for (const [i, part] of parts.entries()) {
    if (part === '.' && i > 0 && i < parts.length - 1) continue
    const last = result.at(-1)
    if (part === '..' && last && last !== '.' && last !== '..' && (!pattern || last !== '**')) result.pop()
    else if (!pattern || part !== '**' || last !== '**') result.push(part)
  }
  if (result.length === 2 && result[0] === '.' && (!result[1] || result[1] === '.')) result.pop()
  return result.length ? result : ['']
}

function globTest(part, windows) {
  if (part === '**') return null
  if (!/[*?[{]|[!+@]\(/.test(part)) return name => name === part
  const expression = picomatch.makeRe(part, {
    nonegate: true, posix: true, literalBrackets: false, strictSlashes: true,
    nocase: windows || process.platform === 'win32' || process.platform === 'darwin',
  })
  const empty = /^[!?*]\([^()]*\)$/.test(part)
  const dot = part.startsWith('.') || part.startsWith('[.]') || /^[+?*@]\(/.test(part)
  return name => {
    if (!name) return empty
    if (name.startsWith('.')) {
      if (!dot) return false
      if (name === '.' || name === '..') return part.replaceAll('[.]', '.') === name
    }
    return expression.test(name)
  }
}

function matchesGlob(value, pattern, windows) {
  if (!pattern) return value === ''
  // 先区分展开后路径层级或隐藏文件匹配规则不同的分支。
  for (const group of pattern.matchAll(/\{([^{}]*)\}/g)) {
    if (!group[1].includes(',')) continue
    const choices = group[1].split(',')
    if (!choices.some(item => !item || item.startsWith('.') || item === '**' || /[\\/]/.test(item))) continue
    const before = pattern.slice(0, group.index)
    const after = pattern.slice(group.index + group[0].length)
    return choices.some(item => matchesGlob(value, before + item + after, windows))
  }
  const file = globParts(windows ? value.replaceAll('\\', '/') : value, windows)
  const parts = globParts(pattern.replaceAll('\\', '/'), windows, true)
  if (windows && /^[a-z]:$/i.test(file[0]) && /^[a-z]:$/i.test(parts[0])) {
    file[0] = file[0].toLowerCase()
    parts[0] = parts[0].toLowerCase()
  }
  const tests = parts.map(part => globTest(part, windows))
  // ** 先尝试消耗零段，失败才逐段扩展，不能越过隐藏目录。
  let i = 0
  let j = 0
  let retry = -1
  let start = 0
  while (i < file.length) {
    if (tests[j] === null) {
      retry = ++j
      start = i
    } else if (tests[j]?.(file[i])) {
      i++
      j++
    } else if (j === tests.length && i === file.length - 1 && !file[i]) {
      return true
    } else if (retry >= 0 && !file[start].startsWith('.')) {
      i = ++start
      j = retry
    } else {
      return false
    }
  }
  return j === tests.length
}

path.win32 = win32
win32.posix = path
path.toNamespacedPath = path._makeLong
win32.normalize = normalizeWin32
win32.join = (...args) => {
  const pieces = args.filter(Boolean)
  const raw = pieces.join('\\')
  if (!raw.split('\\').some(reservedDevice)) return joinWindows(...args)
  const joined = /^[\\/]{2}[^\\/]/.test(pieces[0]) ? raw : raw.replace(/^[\\/]+/, '\\')
  return joined.replaceAll('/', '\\')
}
for (const api of [path, win32]) {
  api.matchesGlob = (value, pattern) => {
    if (typeof value !== 'string') invalidArgumentType('path', 'of type string', value)
    if (typeof pattern !== 'string') invalidArgumentType('pattern', 'of type string', pattern)
    return matchesGlob(value, pattern, api === win32)
  }
  api.format = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalidArgumentType('pathObject', 'of type object', value)
    const dir = value.dir || value.root
    let base = value.base
    if (!base) {
      const name = value.name || ''
      const ext = value.ext || ''
      base = name + (ext && ext[0] !== '.' ? '.' + ext : ext)
    }
    return dir ? dir + (dir === value.root ? '' : api.sep) + base : base
  }
  for (const key of ['parse', 'normalize', 'join', 'resolve', 'relative', 'dirname', 'basename', 'extname', 'isAbsolute']) {
    const original = api[key]
    api[key] = (...args) => {
      if (key === 'resolve') {
        // resolve 会从右至左读取参数，遇到完整的绝对路径就不再检查更早的值。
        try {
          return original(...args)
        } catch (error) {
          for (let i = args.length - 1; i >= 0; i--) {
            if (typeof args[i] !== 'string') invalidArgumentType('paths[' + i + ']', 'of type string', args[i])
          }
          throw error
        }
      }
      if (key === 'join') {
        for (const part of args) if (typeof part !== 'string') invalidArgumentType('path', 'of type string', part)
      } else if (key === 'relative') {
        if (typeof args[0] !== 'string') invalidArgumentType('from', 'of type string', args[0])
        if (typeof args[1] !== 'string') invalidArgumentType('to', 'of type string', args[1])
      } else {
        if (key === 'basename' && args[1] !== undefined && typeof args[1] !== 'string') {
          invalidArgumentType('suffix', 'of type string', args[1])
        }
        if (typeof args[0] !== 'string') invalidArgumentType('path', 'of type string', args[0])
      }
      return original(...args)
    }
    Object.defineProperties(api[key], { length: { value: original.length }, name: { value: key } })
  }
}

function invalidUrl(input) {
  return Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input })
}

function filePath(input, windows, binary) {
  let parsed = input
  if (typeof input === 'string') {
    try {
      parsed = new URL(input)
    } catch {
      throw invalidUrl(input)
    }
  } else if (!(input instanceof URL)) {
    invalidArgumentType('path', 'of type string or an instance of URL', input)
  }
  if (parsed.protocol !== 'file:') {
    throw Object.assign(new TypeError('The URL must be of scheme file'), { code: 'ERR_INVALID_URL_SCHEME' })
  }
  const { hostname, pathname } = parsed
  if (!windows && hostname) {
    throw Object.assign(new TypeError('File URL host must be "localhost" or empty on ' + process.platform), {
      code: 'ERR_INVALID_FILE_URL_HOST',
    })
  }
  function badPath(reason) {
    throw Object.assign(new TypeError('File URL path ' + reason), { code: 'ERR_INVALID_FILE_URL_PATH', input: parsed })
  }
  // 字符串路径不允许通过百分号转义引入分隔符。Buffer 接口按字节返回，允许非 UTF-8 文件名。
  if (!binary && (/%2f/i.test(pathname) || (windows && /%5c/i.test(pathname)))) {
    badPath(windows ? 'must not include encoded \\ or / characters' : 'must not include encoded / characters')
  }
  const normalized = windows ? pathname.replaceAll('/', '\\') : pathname
  const value = binary ? Buffer.from(percentDecodeString(normalized)) : decodeURIComponent(normalized)
  if (!windows) return value
  if (hostname) {
    const root = '\\\\' + url.domainToUnicode(hostname)
    return binary ? Buffer.concat([Buffer.from(root), value]) : root + value
  }
  const drive = binary ? value.toString('latin1', 1, 3) : value.slice(1, 3)
  if (!/^[a-z]:$/i.test(drive)) badPath('must be absolute')
  return binary ? value.subarray(1) : value.slice(1)
}

function domainToASCII(domain) {
  if (!arguments.length) {
    throw Object.assign(new TypeError('The "domain" argument must be specified'), { code: 'ERR_MISSING_ARGS' })
  }
  const host = (domain + '').replace(/[\r\n\t]/g, '').split(/[\\/?#]/, 1)[0]
  if (!host || /[@\x00-\x20]/.test(host) || (host.includes(':') && !/^\[.*\]$/.test(host))) return ''
  try {
    return new URL('http://' + host).hostname
  } catch {
    return ''
  }
}

function pathToFileURL(input, options) {
  if (typeof input !== 'string') invalidArgumentType('path', 'of type string', input)
  const windows = options?.windows
  let host = ''
  let resolved = windows ? (input.startsWith('\\\\') ? input : win32.resolve(input)) : path.resolve(input)
  if (windows && resolved.startsWith('\\\\')) {
    const start = resolved.startsWith('\\\\?\\UNC\\') ? 8 : 2
    const end = resolved.indexOf('\\', start)
    if (end === -1 || end === start) {
      const reason = end < 0 ? 'Missing UNC resource path' : 'Empty UNC servername'
      throw Object.assign(new TypeError("The argument 'path' " + reason + '. Received ' + inspect(resolved)), {
        code: 'ERR_INVALID_ARG_VALUE',
      })
    }
    const server = resolved.slice(start, end)
    resolved = resolved.slice(end)
    host = domainToASCII(server)
    if (!host && !/^[?#/]/.test(server)) throw invalidUrl(resolved)
  } else if ((input.endsWith('/') || (windows && input.endsWith('\\'))) && !resolved.endsWith('/')) {
    resolved += '/'
  }
  if (windows) resolved = resolved.replaceAll('\\', '/')
  if (!resolved.startsWith('/')) resolved = '/' + resolved
  const encoded = resolved.replace(/[\x00-\x20"#%<>?[\]\\^~\x60{|}\x7f]/g, char =>
    '%' + char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase())
  return new URL('file://' + host + encoded)
}

function format(value, options) {
  if (typeof value === 'string') return legacyUrl.format(value)
  if (!value || typeof value !== 'object') invalidArgumentType('urlObject', 'one of type object or string', value)
  if (!(value instanceof URL)) return legacyUrl.format(value)
  if (options && (typeof options !== 'object' || Array.isArray(options))) invalidArgumentType('options', 'of type object', options)
  const copy = new URL(value.href)
  if (!(options?.auth ?? true)) {
    copy.username = ''
    copy.password = ''
  }
  if (!(options?.fragment ?? true)) copy.hash = ''
  if (!(options?.search ?? true)) copy.search = ''
  if (!options?.unicode || !copy.hostname) return copy.href
  const offset = copy.protocol.length + 2 + (copy.username || copy.password ? copy.username.length + 1 : 0) +
    (copy.password ? copy.password.length + 1 : 0)
  return copy.href.slice(0, offset) + url.domainToUnicode(copy.hostname) + copy.href.slice(offset + copy.hostname.length)
}

const url = {
  ...legacyUrl, URL, URLSearchParams, URLPattern,
  format, pathToFileURL, domainToASCII,
  fileURLToPath(input, options = {}) {
    return filePath(input, options?.windows, false)
  },
  fileURLToPathBuffer(input, options = {}) {
    return filePath(input, options?.windows, true)
  },
  urlToHttpOptions(input) {
    if (!input || typeof input !== 'object') invalidArgumentType('url', 'of type object', input)
    const { protocol, hostname, hash, search, pathname, href, port, username, password } = input
    const out = Object.assign(Object.create(null), input, {
      protocol, hostname: hostname?.[0] === '[' ? hostname.slice(1, -1) : hostname, hash, search, pathname,
      path: (pathname || '') + (search || ''), href,
    })
    if (port !== '') out.port = Number(port)
    if (username || password) out.auth = decodeURIComponent(username) + ':' + decodeURIComponent(password)
    return out
  },
  domainToUnicode(domain) {
    const ascii = domainToASCII(...arguments)
    return ascii.startsWith('[') ? ascii : tr46.toUnicode(ascii).domain
  },
}

export const pathModules = { path, 'path/posix': path, 'path/win32': win32, url }
