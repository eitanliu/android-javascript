import packet from 'dns-packet'
import ipaddr from 'ipaddr.js'
import { addressText, isIP } from './addresses'
import { beginTiming } from './diagnostics'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { constructorNames, customPromisifyArgs } from './properties'

const records = {
  A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33,
  NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257,
}
const names = {
  A: '4', AAAA: '6', ANY: 'Any', NS: 'Ns', CNAME: 'Cname', SOA: 'Soa', PTR: 'Ptr', MX: 'Mx',
  TXT: 'Txt', SRV: 'Srv', NAPTR: 'Naptr', TLSA: 'Tlsa', CAA: 'Caa',
}

function queryName(type) {
  return type === 'reverse' ? 'getHostByAddr' : 'query' + type[0] + type.slice(1).toLowerCase()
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
      value = { exchange: data.exchange, priority: data.preference, type }
      break
    case 'SRV':
      value = { name: data.target, port: data.port, priority: data.priority, weight: data.weight, type }
      break
    case 'SOA':
      value = { nsname: data.mname, hostmaster: data.rname, serial: data.serial, refresh: data.refresh,
        retry: data.retry, expire: data.expire, minttl: data.minimum, type: all ? type : undefined }
      break
    case 'CAA':
      value = { critical: data.flags, type, [data.tag]: data.value }
      break
    case 'TLSA':
      value = { certUsage: data.usage, selector: data.selector, match: data.matchingType,
        data: Uint8Array.from(data.certificate).buffer }
      break
    case 'NAPTR':
      value = { flags: data.flags, service: data.services, regexp: data.regexp, replacement: data.replacement,
        order: data.order, preference: data.preference, type: all ? type : undefined }
      break
    default:
      value = all ? { value: data } : data
  }
  return all ? { ...value, type } : value
}

function dnsError(code, host, syscall) {
  const error = Object.assign(new Error([syscall, code, host].filter(Boolean).join(' ')), { code, hostname: host })
  if (syscall) error.syscall = syscall
  return error
}

function fail(code, message, Type = TypeError) {
  const error = Object.assign(new Type(message), { code })
  Object.defineProperty(error, 'toString', {
    configurable: true,
    writable: true,
    value() {
      return this.name + ' [' + this.code + ']: ' + this.message
    },
  })
  throw error
}

function invalidValue(name, value, reason = 'is invalid') {
  const kind = name.includes('.') ? 'property' : 'argument'
  fail('ERR_INVALID_ARG_VALUE', "The " + kind + " '" + name + "' " + reason + '. Received ' + inspect(value))
}

function oneOf(name, value, choices) {
  if (!choices.includes(value)) invalidValue(name, value, 'must be one of: ' + choices.map(item => inspect(item)).join(', '))
}

function validateName(name, value) {
  if (typeof value !== 'string') invalidArgumentType(name, 'of type string', value)
  if (value.includes('\0')) invalidValue(name, value, 'must be a string without null bytes')
}

function validateCallback(callback) {
  if (typeof callback !== 'function') invalidArgumentType('callback', 'of type function', callback)
}

function validatePort(value) {
  if (!['string', 'number'].includes(typeof value) || !String(value).trim() || !Number.isInteger(+value) ||
      +value < 0 || +value > 65535) {
    const received = value == null ? String(value) : 'type ' + typeof value + ' (' + inspect(value) + ')'
    fail('ERR_SOCKET_BAD_PORT', 'Port should be >= 0 and < 65536. Received ' + received + '.', RangeError)
  }
}

// 系统端口只返回反查主机名。常用 TCP 服务采用标准名称，未覆盖的端口保留十进制数字。
const services = {
  7: 'echo', 9: 'discard', 20: 'ftp-data', 21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp',
  53: 'domain', 80: 'http', 110: 'pop3', 143: 'imap', 389: 'ldap', 443: 'https', 587: 'submission',
  636: 'ldaps', 993: 'imaps', 995: 'pop3s', 3306: 'mysql', 5432: 'postgresql', 8080: 'http-alt',
}

function lookupFailure(error, host, syscall) {
  if (error.code === 'ENOTFOUND' || error.message === 'ENOTFOUND') throw dnsError('ENOTFOUND', host, syscall)
  throw error
}

function resolverValue(value, name, min, max) {
  if (typeof value !== 'number') invalidArgumentType('options.' + name, 'of type number', value)
  if (!Number.isInteger(value) || value < min || value > max) {
    const requirement = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    fail('ERR_OUT_OF_RANGE', 'The value of "options.' + name + '" is out of range. It must be ' +
      requirement + '. Received ' + inspect(value), RangeError)
  }
  return value
}

function normalizeServers(values) {
  if (!Array.isArray(values)) invalidArgumentType('servers', 'an instance of Array', values)
  return [...new Set(values.map((value, index) => {
    validateName('servers[' + index + ']', value)
    let host = value
    let port = 53
    if (!isIP(value)) {
      const parts = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(value)
      if (!parts) fail('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + value)
      host = parts[1] ?? parts[2]
      port = Number(parts[3]) || 53
    }
    const family = isIP(host)
    if (!family) fail('ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + value)
    validatePort(port)
    const address = ipaddr.parse(host).toString()
    if (port === 53) return address
    return (family === 6 ? '[' + address + ']' : address) + ':' + port
  }))]
}

export function dnsModules(request, servers) {
  let order = 'verbatim'
  const orders = ['verbatim', 'ipv4first', 'ipv6first']
  // 两个入口接受相同的查询标志，常量只由回调模块导出。
  const { ADDRCONFIG, ALL, V4MAPPED, ...codes } = NODE_DNS_CODES
  const routing = {
    ...codes,
    getDefaultResultOrder: () => order,
    setDefaultResultOrder(value) {
      oneOf('dnsOrder', value, orders)
      order = value
    },
  }
  // 参数错误在创建 Promise 或发起宿主请求前抛出。仅回调接口接受 IPv4 和 IPv6 字符串。
  function lookupOptions(options, callbackMode) {
    const numeric = typeof options === 'number'
    if (!numeric && options != null && typeof options !== 'object') {
      invalidArgumentType('options', 'of type object or integer', options)
    }
    const hints = options?.hints
    if (hints != null) {
      if (typeof hints !== 'number') invalidArgumentType('options.hints', 'of type number', hints)
      if (hints & ~(V4MAPPED | ADDRCONFIG | ALL)) invalidValue('hints', hints >>> 0)
    }
    let family = numeric ? options : options?.family ?? 0
    if (callbackMode && (family === 'IPv4' || family === 'IPv6')) family = Number(family.at(-1))
    oneOf(numeric ? 'family' : 'options.family', family, [0, 4, 6])
    const all = options?.all ?? false
    if (typeof all !== 'boolean') invalidArgumentType('options.all', 'of type boolean', all)
    const verbatim = options?.verbatim
    if (verbatim != null && typeof verbatim !== 'boolean') invalidArgumentType('options.verbatim', 'of type boolean', verbatim)
    const selected = options?.order ?? (verbatim == null ? order : verbatim ? 'verbatim' : 'ipv4first')
    oneOf('options.order', selected, orders)
    return { __proto__: null, family, all, selected, hints: hints ?? 0, callbackMode }
  }
  function lookupResult(host, options, measured = true) {
    const { family, all, selected, hints } = options
    if (!host) return all ? [] : { address: null, family: family === 6 ? 6 : 4 }
    const literal = isIP(host)
    if (literal) {
      const item = { address: host, family: literal }
      return all ? [item] : item
    }
    // 只向宿主查询一次原名称。V4MAPPED 仅用于 IPv6 查询，ALL 决定有原生 IPv6 时是否保留映射项。
    const mapped = family === 6 && (hints & V4MAPPED) !== 0
    const complete = measured ? beginTiming('dns', 'lookup') : undefined
    return request('socket', ['lookup', host, mapped ? 0 : family]).promise.then(values => {
      // Android 的 InetAddress 可能返回展开的 IPv6 文本。字面量在上面直接返回，不重写调用方的拼写。
      for (const item of values) {
        if (item.family === 6 && !item.address.includes('%')) item.address = addressText(item.address)
      }
      if (mapped) {
        const native = values.filter(item => item.family === 6)
        values = native.length && !(hints & ALL) ? native : values.map(item => item.family === 4
          ? { address: '::ffff:' + item.address, family: 6 }
          : item)
      }
      if (!values.length) throw dnsError('ENOTFOUND', host, 'getaddrinfo')
      if (selected !== 'verbatim') values.sort((a, b) => selected === 'ipv4first' ? a.family - b.family : b.family - a.family)
      if (complete) {
        const detail = {
          hostname: host, family, hints, verbatim: selected === 'verbatim', order: selected,
          addresses: all ? values : values.map(item => item.address),
        }
        // 仅在这次查询自己的选项副本上延迟报告。回调执行完才投递，失败时不生成成功计时。
        if (options.callbackMode) options.finish = () => complete(detail)
        else complete(detail)
      }
      return all ? values : values[0]
    }, error => lookupFailure(error, host, 'getaddrinfo'))
  }
  function lookup(host, options) {
    if (host) validateName('hostname', host)
    return Promise.resolve(lookupResult(host, lookupOptions(options, false)))
  }

  let query
  class ResolverBase {
    #pending = new Set()
    #servers = servers?.length ? normalizeServers(servers) : undefined
    #local = new Map()
    #timeout
    #tries
    #maxTimeout
    constructor(options = undefined) {
      const { timeout = -1, tries = 4, maxTimeout = 0 } = { ...options }
      this.#timeout = resolverValue(timeout, 'timeout', -1, 0x7fffffff)
      this.#tries = resolverValue(tries, 'tries', 1, 0x7fffffff)
      this.#maxTimeout = resolverValue(maxTimeout, 'maxTimeout', 0, 0xffffffff)
    }
    setLocalAddress(first, second) {
      validateName('ipv4', first)
      if (second !== undefined) validateName('ipv6', second)
      const addresses = new Map()
      for (const value of second === undefined ? [first] : [first, second]) {
        const family = isIP(value)
        if (!family) fail('ERR_INVALID_ARG_VALUE', 'Invalid IP address.')
        if (addresses.has(family)) fail('ERR_INVALID_ARG_VALUE', 'Cannot specify two IPv' + family + ' addresses.')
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
    static {
      query = (resolver, type, host, ttl) => type === 'reverse'
        ? resolver.#reverse(host) : resolver.#resolve(host, type, ttl)
    }
    async #reverse(ip) {
      if (this.#servers || this.#local.size) {
        const address = ipaddr.parse(ip)
        const host = isIP(ip) === 4 ? address.toByteArray().reverse().join('.') + '.in-addr.arpa'
          : Buffer.from(address.toByteArray()).toString('hex').split('').reverse().join('.') + '.ip6.arpa'
        return this.#resolve(host, 'PTR', false)
      }
      return [await request('socket', ['reverse', ip]).promise]
    }
    async #resolve(host, type, ttl) {
      const selected = this.#servers ?? [null]
      if (!selected.length) throw dnsError('ESERVFAIL', host)
      let task
      let stop
      const cancelled = new Promise((_, reject) => {
        stop = () => {
          task.cancel()
          reject(dnsError('ECANCELLED', host, queryName(type)))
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
            if (!source && server === null && error.message === 'ENOTSUP' && (type === 'A' || type === 'AAAA') && !ttl) {
              const options = lookupOptions({ family: type === 'A' ? 4 : 6, all: true }, false)
              return (await lookupResult(host, options, false)).map(item => item.address)
            }
            if (index + 1 < attempts && ['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'].includes(error.message)) continue
            if (/^E[A-Z]+$/.test(error.message)) throw dnsError(error.message, host, queryName(type))
            throw error
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
        const response = packet.decode(Buffer.from(raw, 'base64'))
        const all = type === 'ANY'
        const results = response.answers.filter(item => all || item.type === type)
          .map(item => format(item, all, ttl))
        if (!results.length) throw dnsError('ENODATA', host, queryName(type))
        return type === 'SOA' ? results[0] : results
      } finally {
        this.#pending.delete(stop)
      }
    }
  }

  function recordType(type) {
    if (typeof type !== 'string') invalidArgumentType('rrtype', 'of type string', type)
    if (!Object.hasOwn(records, type)) invalidValue('rrtype', type)
    return type
  }

  function resolveQuery(resolver, host, type, options, callback) {
    validateName('name', host)
    if (arguments.length === 5) validateCallback(callback)
    const ttl = !!options?.ttl
    if (type === 'reverse' && !isIP(host)) {
      const error = Object.assign(dnsError('EINVAL', host, queryName(type)), { errno: -22 })
      if (callback) throw error
      return Promise.reject(error)
    }
    const complete = beginTiming('dns', queryName(type))
    const pending = query(resolver, type, host, ttl)
    if (!callback && !complete) return pending
    const completed = pending.then(result => {
      callback?.(null, result)
      complete?.({ host, ttl, result })
      return result
    }, callback)
    if (!callback) return completed
    return {}
  }

  // 两种入口共享解析状态和取消逻辑，具体请求仍归属于创建它的 Resolver。
  class Resolver extends ResolverBase {}
  class PromiseResolver extends ResolverBase {}
  constructorNames({ ResolverBase, Resolver })
  constructorNames({ Resolver: PromiseResolver })
  const methods = ['getServers', 'resolve']
  const callbackMethods = Object.create(null)
  const promiseMethods = Object.create(null)
  for (const type of ['ANY', 'A', 'AAAA', 'CAA', 'CNAME', 'MX', 'NS', 'TLSA', 'TXT', 'SRV', 'PTR', 'NAPTR', 'SOA', 'reverse']) {
    const method = type === 'reverse' ? 'reverse' : 'resolve' + names[type]
    const callbackQuery = function (host, callback) {
      const options = arguments.length > 2 ? callback : undefined
      if (arguments.length > 2) callback = arguments[2]
      return resolveQuery(this, host, type, options, callback)
    }
    const promiseQuery = function (host, options) {
      return resolveQuery(this, host, type, options)
    }
    for (const fn of [callbackQuery, promiseQuery]) Object.defineProperty(fn, 'name', { value: queryName(type) })
    Resolver.prototype[method] = callbackMethods[type] = callbackQuery
    PromiseResolver.prototype[method] = promiseMethods[type] = promiseQuery
    methods.push(method)
  }
  Resolver.prototype.resolve = function resolve(host, type, callback) {
    if (typeof type === 'function') return callbackMethods.A.call(this, host, type)
    return callbackMethods[recordType(type)].call(this, host, callback)
  }
  PromiseResolver.prototype.resolve = function resolve(host, type) {
    return promiseMethods[type === undefined ? 'A' : recordType(type)].call(this, host)
  }

  let selected
  let callbacksLoaded = false
  let promisesLoaded = false
  let linked = false
  function bind(api, values) {
    const resolver = new api.Resolver()
    if (values) resolver.setServers(values)
    for (const name of methods) api[name] = resolver[name].bind(resolver)
  }
  function validateService(ip, port) {
    if (typeof ip !== 'string') invalidArgumentType('address', 'of type string', ip)
    if (!isIP(ip)) invalidValue('address', ip)
    validatePort(port)
  }
  async function service(ip, port) {
    const hostname = await request('socket', ['reverse', ip]).promise.catch(error => lookupFailure(error, ip, 'getnameinfo'))
    return { hostname, service: services[port] ?? String(port) }
  }
  function lookupService(ip, port) {
    if (arguments.length !== 2) fail('ERR_MISSING_ARGS', 'The "address" and "port" arguments must be specified')
    validateService(ip, port)
    const complete = beginTiming('dns', 'lookupService')
    const pending = service(ip, +port)
    if (!complete) return pending
    return pending.then(result => {
      complete({ host: ip, port: +port, ...result })
      return result
    })
  }
  const promises = {
    ...routing, lookup, lookupService, Resolver: PromiseResolver,
    setServers: function defaultResolverSetServers(values) {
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
    ...routing, Resolver, ADDRCONFIG, ALL, V4MAPPED,
    get promises() {
      linked = true
      return loadPromises()
    },
    setServers: function defaultResolverSetServers(values) {
      selected = normalizeServers(values)
      bind(dns, selected)
      if (linked) bind(promises, selected)
    },
    lookupService: function lookupService(ip, port, callback) {
      'use strict'
      if (arguments.length !== 3) fail('ERR_MISSING_ARGS', 'The "address", "port", and "callback" arguments must be specified')
      validateService(ip, port)
      validateCallback(callback)
      const complete = beginTiming('dns', 'lookupService')
      service(ip, +port).then(result => {
        callback(null, result.hostname, result.service)
        complete?.({ host: ip, port: +port, ...result })
      }, callback)
      return {}
    },
    lookup: function lookup(host, options, callback) {
      'use strict'
      if (host) validateName('hostname', host)
      if (typeof options === 'function') {
        callback = options
        options = undefined
      } else if (arguments.length === 2 && options != null && !['object', 'number'].includes(typeof options)) {
        validateCallback(options)
      }
      validateCallback(callback)
      const selected = lookupOptions(options, true)
      const result = lookupResult(host, selected)
      const done = result => {
        if (Array.isArray(result)) callback(null, result)
        else callback(null, result.address, result.family)
        selected.finish?.()
      }
      if (!host || isIP(host)) process.nextTick(done, result)
      else result.then(done, callback)
      return {}
    },
  }
  constructorNames({ defaultResolverSetServers: dns.setServers })
  constructorNames({ defaultResolverSetServers: promises.setServers })
  constructorNames({ lookup: dns.lookup, lookupService: dns.lookupService })
  Object.defineProperty(dns.lookup, customPromisifyArgs, { value: ['address', 'family'] })
  Object.defineProperty(dns.lookupService, customPromisifyArgs, { value: ['hostname', 'service'] })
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
