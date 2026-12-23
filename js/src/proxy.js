export const proxyOption = Symbol('proxyEnv')
let active

function parseProxy(value) {
  if (!value) return undefined
  let url
  try {
    url = new URL(value)
  } catch {
    throw Object.assign(new TypeError('Invalid proxy URL'), { code: 'ERR_PROXY_INVALID_CONFIG' })
  }
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Object.assign(new TypeError('Only HTTP proxy origins without credentials are supported'), {
      code: 'ERR_PROXY_INVALID_CONFIG',
    })
  }
  return url.origin
}

function configuration(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw Object.assign(new TypeError('Expected a proxy environment'), { code: 'ERR_INVALID_ARG_TYPE' })
  }
  return {
    'http:': parseProxy(env.http_proxy || env.HTTP_PROXY),
    'https:': parseProxy(env.https_proxy || env.HTTPS_PROXY),
    bypass: String(env.no_proxy || env.NO_PROXY || '').toLowerCase().split(/[\s,]+/).filter(Boolean),
  }
}

function matches(url, rule) {
  if (rule === '*') return true
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const suffix = /:(\d+)$/.exec(rule)
  if (suffix && !rule.endsWith(']')) {
    if (suffix[1] !== port) return false
    rule = rule.slice(0, suffix.index)
  }
  const host = url.hostname.toLowerCase()
  if (rule.startsWith('*.')) rule = rule.slice(1)
  return rule.startsWith('.') ? host.endsWith(rule) : host === rule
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
