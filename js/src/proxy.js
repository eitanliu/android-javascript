import { isIPv4 } from './addresses'

export const proxyOption = Symbol('proxyEnv')
let active

function parseProxy(value) {
  if (!value) return undefined
  let url
  try {
    if (/[\r\n]/.test(value)) throw new TypeError()
    url = new URL(value)
  } catch {
    throw Object.assign(new TypeError('Invalid proxy URL'), { code: 'ERR_PROXY_INVALID_CONFIG' })
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Object.assign(new TypeError('Expected an HTTP or HTTPS proxy'), { code: 'ERR_PROXY_INVALID_CONFIG' })
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw Object.assign(new TypeError('Invalid proxy URL'), { code: 'UND_ERR_INVALID_ARG' })
  }
  let authorization
  if (url.username || url.password) {
    const credentials = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)
    authorization = 'Basic ' + Buffer.from(credentials).toString('base64')
  }
  return { origin: url.origin, authorization }
}

function configuration(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw Object.assign(new TypeError('Expected a proxy environment'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return {
    'http:': parseProxy(env.http_proxy || env.HTTP_PROXY),
    'https:': parseProxy(env.https_proxy || env.HTTPS_PROXY),
    bypass: String(env.no_proxy || env.NO_PROXY || '').toLowerCase().split(',').map(entry => entry.trim()),
  }
}

function ipNumber(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0)
}

function matches(url, rule) {
  if (rule === '*') return true
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (rule === host || rule === host + ':' + port) return true
  if (rule.startsWith('.')) return host === rule.slice(1) || host.endsWith(rule)
  if (rule.startsWith('*.')) return host.endsWith(rule.slice(1))
  if (rule.includes('-') && isIPv4(host)) {
    const [from, to] = rule.split('-').map(value => value.trim())
    return isIPv4(from) && isIPv4(to) && ipNumber(from) <= ipNumber(host) && ipNumber(host) <= ipNumber(to)
  }
  return false
}

export function proxyFor(input, init) {
  const options = init && proxyOption in init
    ? init[proxyOption] && configuration(init[proxyOption])
    : active
  if (!options) return null
  const url = new URL(input)
  if (options.bypass.some(rule => matches(url, rule))) return null
  return options[url.protocol] ?? null
}

export function installProxy(http, https) {
  http.setGlobalProxyFromEnv = (env = process.env) => {
    const next = configuration(env)
    const previous = active
    const agents = []
    for (const [protocol, api] of [['http:', http], ['https:', https]]) {
      if (!next[protocol]) continue
      agents.push([api, api.globalAgent])
      api.globalAgent = new api.Agent({ keepAlive: true, proxyEnv: env })
    }
    if (agents.length) active = next
    return () => {
      for (const [api, agent] of agents) api.globalAgent = agent
      if (agents.length) active = previous
    }
  }
}
