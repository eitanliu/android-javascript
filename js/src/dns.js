import packet from 'dns-packet'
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

function dnsError(code, host) {
  return Object.assign(new Error(code + ' ' + host), { code, hostname: host })
}

export function dnsModules(request) {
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
    cancel() {
      for (const task of this.#pending) task()
      this.#pending.clear()
    }
    async reverse(ip) {
      if (!isIP(ip)) throw dnsError('EINVAL', ip)
      return [await request('socket', ['reverse', ip]).promise]
    }
    async resolve(host, type = 'A', options = {}) {
      if (!Object.hasOwn(records, type)) throw new TypeError('Invalid DNS record type')
      const task = request('socket', ['record', host, records[type]])
      let stop
      const cancelled = new Promise((_, reject) => {
        stop = () => {
          task.cancel()
          reject(dnsError('ECANCELLED', host))
        }
        this.#pending.add(stop)
      })
      try {
        let raw
        try {
          raw = await Promise.race([task.promise, cancelled])
        } catch (error) {
          if (error.message === 'ENOTSUP' && (type === 'A' || type === 'AAAA') && !options.ttl) {
            return (await lookup(host, { family: type === 'A' ? 4 : 6, all: true })).map(item => item.address)
          }
          if (/^E[A-Z]+$/.test(error.message)) throw dnsError(error.message, host)
          throw error
        }
        const response = packet.decode(Buffer.from(raw, 'base64'))
        const all = type === 'ANY'
        const results = response.answers.filter(item => all || item.type === type)
          .map(item => format(item, all, options.ttl))
        if (!results.length) throw dnsError('ENODATA', host)
        return type === 'SOA' ? results[0] : results
      } finally {
        this.#pending.delete(stop)
      }
    }
  }

  class Resolver {
    #async = new PromiseResolver()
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

  const sync = new Resolver()
  const async = new PromiseResolver()
  const promises = { ...routing, lookup, Resolver: PromiseResolver, resolve: async.resolve.bind(async) }
  promises.reverse = async.reverse.bind(async)
  promises.lookupService = async (ip, port) => {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid service port')
    const [hostname] = await promises.reverse(ip)
    const services = { 22: 'ssh', 25: 'smtp', 53: 'domain', 80: 'http', 443: 'https' }
    return { hostname, service: services[port] ?? String(port) }
  }
  const dns = {
    ...routing, promises, Resolver, resolve: sync.resolve.bind(sync),
    reverse: sync.reverse.bind(sync),
    lookupService(ip, port, callback) {
      promises.lookupService(ip, port).then(result => callback(null, result.hostname, result.service), callback)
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
    dns[method] = sync[method].bind(sync)
    promises[method] = async[method].bind(async)
  }
  return { dns, 'dns/promises': promises }
}
