import packet from 'dns-packet'
import ipaddr from 'ipaddr.js'
import { isIP } from './addresses'

const records = {
  A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33,
  NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257,
}
const names = {
  A: '4', AAAA: '6', ANY: 'Any', NS: 'Ns', CNAME: 'Cname', SOA: 'Soa', PTR: 'Ptr', MX: 'Mx',
  TXT: 'Txt', SRV: 'Srv', NAPTR: 'Naptr', TLSA: 'Tlsa', CAA: 'Caa',
}

function format({ type, data, ttl }, all, withTtl) {
  let value
  switch (type) {
    case 'A':
    case 'AAAA':
      value = all || withTtl ? { address: data, ttl } : data
      break
    case 'TXT':
      value = data.map(chunk => chunk.toString())
      if (all) value = { entries: value }
      break
    case 'MX':
      value = { exchange: data.exchange, priority: data.preference }
      break
    case 'SRV':
      value = { name: data.target, port: data.port, priority: data.priority, weight: data.weight }
      break
    case 'SOA':
      value = { nsname: data.mname, hostmaster: data.rname, serial: data.serial, refresh: data.refresh,
        retry: data.retry, expire: data.expire, minttl: data.minimum }
      break
    case 'CAA':
      value = { critical: data.flags, [data.tag]: data.value }
      break
    case 'TLSA':
      value = { certUsage: data.usage, selector: data.selector, match: data.matchingType,
        data: Uint8Array.from(data.certificate).buffer }
      break
    case 'NAPTR':
      value = { ...data, service: data.services }
      delete value.services
      break
    default:
      value = all ? { value: data } : data
  }
  return all ? { type, ...value } : value
}

function dnsError(code, host, syscall) {
  const error = Object.assign(new Error([syscall, code, host].filter(Boolean).join(' ')), { code, hostname: host })
  if (syscall) error.syscall = syscall
  return error
}

function resolverValue(value, name, min, max) {
  if (typeof value !== 'number') throw Object.assign(new TypeError('Invalid ' + name), { code: 'ERR_INVALID_ARG_TYPE' })
  if (!Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new RangeError('Invalid ' + name), { code: 'ERR_OUT_OF_RANGE' })
  }
  return value
}

function normalizeServers(values) {
  if (!Array.isArray(values)) throw dnsError('ERR_INVALID_ARG_TYPE', 'servers')
  return [...new Set(values.map(value => {
    if (typeof value !== 'string') throw dnsError('ERR_INVALID_ARG_TYPE', 'server')
    let host = value
    let port = 53
    if (!isIP(value)) {
      const parts = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(value)
      if (!parts) throw dnsError('ERR_INVALID_IP_ADDRESS', value)
      host = parts[1] ?? parts[2]
      port = Number(parts[3]) || 53
    }
    const family = isIP(host)
    if (!family) throw dnsError('ERR_INVALID_IP_ADDRESS', value)
    if (port > 65535) throw dnsError('ERR_SOCKET_BAD_PORT', value)
    const address = ipaddr.parse(host).toString()
    if (port === 53) return address
    return (family === 6 ? '[' + address + ']' : address) + ':' + port
  }))]
}

export function dnsModules(request, servers) {
  let order = 'verbatim'
  const routing = {
    ...NODE_DNS_CODES,
    getDefaultResultOrder: () => order,
    setDefaultResultOrder(value) {
      if (!['verbatim', 'ipv4first', 'ipv6first'].includes(value)) throw new TypeError('Invalid result order')
      order = value
    },
  }
  async function lookup(host, options = {}) {
    const requested = typeof options === 'number' ? options : options.family ?? 0
    const family = requested === 'IPv4' ? 4 : requested === 'IPv6' ? 6 : requested
    if (![0, 4, 6].includes(family)) throw new TypeError('Invalid address family')
    const literal = isIP(host)
    const values = literal ? [{ address: host, family: literal }]
      : await request('socket', ['lookup', host, family]).promise
    const selected = options.order ?? (options.verbatim === false ? 'ipv4first' : order)
    if (selected !== 'verbatim') values.sort((a, b) => selected === 'ipv4first' ? a.family - b.family : b.family - a.family)
    return options.all ? values : values[0]
  }

  class PromiseResolver {
    #pending = new Set()
    #servers = servers?.length ? normalizeServers(servers) : undefined
    #local = new Map()
    #timeout
    #tries
    #maxTimeout
    constructor(options) {
      const { timeout = -1, tries = 4, maxTimeout = 0 } = { ...options }
      this.#timeout = resolverValue(timeout, 'timeout', -1, 0x7fffffff)
      this.#tries = resolverValue(tries, 'tries', 1, 0x7fffffff)
      this.#maxTimeout = resolverValue(maxTimeout, 'maxTimeout', 0, 0xffffffff)
    }
    setLocalAddress(first, second) {
      const addresses = new Map()
      for (const value of second === undefined ? [first] : [first, second]) {
        if (typeof value !== 'string') throw dnsError('ERR_INVALID_ARG_TYPE', 'address')
        const family = isIP(value)
        if (!family || addresses.has(family)) throw dnsError('ERR_INVALID_ARG_VALUE', value)
        addresses.set(family, ipaddr.parse(value).toString())
      }
      this.#local = addresses
    }
    getServers() {
      return this.#servers?.slice() ?? []
    }
    setServers(values) {
      const next = normalizeServers(values)
      if (this.#pending.size) throw dnsError('ERR_DNS_SET_SERVERS_FAILED', 'queries pending')
      this.#servers = next
    }
    cancel() {
      for (const task of this.#pending) task()
      this.#pending.clear()
    }
    async reverse(ip) {
      if (!isIP(ip)) throw dnsError('EINVAL', ip)
      if (this.#servers || this.#local.size) {
        const address = ipaddr.parse(ip)
        const host = isIP(ip) === 4 ? address.toByteArray().reverse().join('.') + '.in-addr.arpa'
          : Buffer.from(address.toByteArray()).toString('hex').split('').reverse().join('.') + '.ip6.arpa'
        return this.resolve(host, 'PTR')
      }
      return [await request('socket', ['reverse', ip]).promise]
    }
    async resolve(host, type = 'A', options = {}) {
      if (!Object.hasOwn(records, type)) throw new TypeError('Invalid DNS record type')
      const selected = this.#servers ?? [null]
      if (!selected.length) throw dnsError('ESERVFAIL', host)
      let task
      let stop
      const cancelled = new Promise((_, reject) => {
        stop = () => {
          task.cancel()
          reject(dnsError('ECANCELLED', host, 'query' + type))
        }
        this.#pending.add(stop)
      })
      try {
        let raw
        const attempts = this.#tries * selected.length
        for (let index = 0; index < attempts; index++) {
          const server = selected[index % selected.length]
          const family = server ? server.includes('::') || server.startsWith('[') || isIP(server) === 6 ? 6 : 4 : 0
          const source = family ? this.#local.get(family) : this.#local.values().next().value
          const initial = this.#timeout > 0 ? this.#timeout : 2000
          const timeout = Math.min(this.#maxTimeout || 0xffffffff, initial * 2 ** Math.floor(index / selected.length))
          task = request('socket', ['record', host, records[type], server, source, timeout])
          const pending = [task.promise, cancelled]
          let timer
          if (this.#timeout >= 0 || this.#maxTimeout > 0) {
            pending.push(new Promise((_, reject) => {
              timer = setTimeout(() => {
                task.cancel()
                reject(new Error('ETIMEOUT'))
              }, timeout)
            }))
          }
          try {
            raw = await Promise.race(pending)
            break
          } catch (error) {
            if (!source && server === null && error.message === 'ENOTSUP' && (type === 'A' || type === 'AAAA') && !options.ttl) {
              return (await lookup(host, { family: type === 'A' ? 4 : 6, all: true })).map(item => item.address)
            }
            if (index + 1 < attempts && ['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'].includes(error.message)) continue
            if (/^E[A-Z]+$/.test(error.message)) throw dnsError(error.message, host, 'query' + type)
            throw error
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
        const response = packet.decode(Buffer.from(raw, 'base64'))
        const all = type === 'ANY'
        const results = response.answers.filter(item => all || item.type === type)
          .map(item => format(item, all, options.ttl))
        if (!results.length) throw dnsError('ENODATA', host, 'query' + type)
        return type === 'SOA' ? results[0] : results
      } finally {
        this.#pending.delete(stop)
      }
    }
  }

  class Resolver {
    #async
    constructor(options) {
      this.#async = new PromiseResolver(options)
    }
    setLocalAddress(first, second) {
      this.#async.setLocalAddress(first, second)
    }
    getServers() {
      return this.#async.getServers()
    }
    setServers(values) {
      this.#async.setServers(values)
    }
    cancel() {
      this.#async.cancel()
    }
    reverse(ip, callback) {
      return this.method('reverse', [ip, callback])
    }
    resolve(host, type, callback) {
      if (typeof type === 'function') {
        callback = type
        type = 'A'
      }
      this.#async.resolve(host, type).then(result => callback(null, result), callback)
    }
    method(key, args) {
      const callback = args.pop()
      if (typeof callback !== 'function') throw new TypeError('Expected DNS callback')
      this.#async[key](...args).then(result => callback(null, result), callback)
    }
  }

  let selected
  let callbacksLoaded = false
  let promisesLoaded = false
  let linked = false
  const methods = ['getServers', 'resolve', 'reverse']
  function bind(api, values) {
    const resolver = new api.Resolver()
    if (values) resolver.setServers(values)
    for (const name of methods) api[name] = resolver[name].bind(resolver)
  }
  async function lookupService(ip, port) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid service port')
    const hostname = await request('socket', ['reverse', ip]).promise
    const services = { 22: 'ssh', 25: 'smtp', 53: 'domain', 80: 'http', 443: 'https' }
    return { hostname, service: services[port] ?? String(port) }
  }
  const promises = {
    ...routing, lookup, lookupService, Resolver: PromiseResolver,
    setServers(values) {
      selected = normalizeServers(values)
      bind(promises, selected)
    },
  }
  function loadPromises() {
    if (!promisesLoaded) bind(promises, selected)
    promisesLoaded = true
    return promises
  }
  const dns = {
    ...routing, Resolver,
    get promises() {
      linked = true
      return loadPromises()
    },
    setServers(values) {
      selected = normalizeServers(values)
      bind(dns, selected)
      if (linked) bind(promises, selected)
    },
    lookupService(ip, port, callback) {
      lookupService(ip, port).then(result => callback(null, result.hostname, result.service), callback)
    },
    lookup(host, options, callback) {
      if (typeof options === 'function') {
        callback = options
        options = {}
      }
      if (typeof callback !== 'function') throw new TypeError('Missing DNS callback')
      lookup(host, options).then(result => {
        if (Array.isArray(result)) callback(null, result)
        else callback(null, result.address, result.family)
      }, callback)
    },
  }
  for (const [type, suffix] of Object.entries(names)) {
    const method = 'resolve' + suffix
    PromiseResolver.prototype[method] = function (host, options) {
      return this.resolve(host, type, options)
    }
    Resolver.prototype[method] = function (...args) {
      return this.method(method, args)
    }
    methods.push(method)
  }
  // 两个入口首次加载时绑定当时的默认解析器，只有访问 dns.promises 才建立后续联动。
  return {
    callbacks() {
      if (!callbacksLoaded) bind(dns, selected)
      callbacksLoaded = true
      return dns
    },
    promises: loadPromises,
  }
}
