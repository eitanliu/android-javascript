import ipaddr from 'ipaddr.js'
import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

export const isIPv4 = address => ipaddr.IPv4.isValidFourPartDecimal(`${address}`)
export function isIPv6(address) {
  address = `${address}`
  if (!address.includes(':')) return false
  const zone = address.indexOf('%')
  if (zone >= 0) {
    if (!/^[\da-z.:-]+$/i.test(address.slice(zone + 1))) return false
    address = address.slice(0, zone)
  }
  if (address.includes('.') && !isIPv4(address.slice(address.lastIndexOf(':') + 1))) return false
  return ipaddr.IPv6.isValid(address)
}
export const isIP = address => isIPv4(address) ? 4 : isIPv6(address) ? 6 : 0

function invalid(code, message) {
  return failure(TypeError, code, message)
}

function numberOf(address) {
  // IPv4 与其映射形式共用比较空间。规则的原始地址族仍用于输出和日志。
  const ip = ipaddr.parse(address)
  const mapped = ip.kind() === 'ipv4' ? ip.toIPv4MappedAddress() : ip
  return mapped.toByteArray().reduce((number, byte) => (number << 8n) | BigInt(byte), 0n)
}

export function addressText(address) {
  const ip = ipaddr.parse(address)
  if (ip.kind() === 'ipv6' && ip.isIPv4MappedAddress()) return '::ffff:' + ip.toIPv4Address()
  return ip.toString()
}

export function checkSocketInteger(name, value, max, min = 0) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' +
      range + '. Received ' + value)
  }
}

function nested(value, options) {
  return inspect(value, { ...options, depth: options.depth == null ? null : options.depth - 1 })
}

let cloneSocketAddress
let cloneBlockList
export let socketAddressData
export let blockListRules

// libuv 只在带区域标识时使用 39 字符的 IPv6 地址部分。纯 isIPv6 仍按输入字符串独立校验。
function socketHost(address, family) {
  const zone = family === 'ipv6' ? address.indexOf('%') : -1
  return zone < 0 ? address : address.slice(0, Math.min(zone, 39))
}

export function cloneAddress(value) {
  return cloneSocketAddress(value) ?? cloneBlockList(value)
}

export class SocketAddress {
  #address
  #port
  #family
  #flowlabel

  static {
    socketAddressData = value => {
      if (#address in value) {
        return { address: value.#address, family: value.#family, port: value.#port, flowlabel: value.#flowlabel }
      }
    }
    cloneSocketAddress = value => {
      const data = socketAddressData(value)
      if (data) return new SocketAddress(data)
    }
  }

  constructor(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      invalidArgumentType('options', 'of type object', options)
    }
    const { family = 'ipv4', address = family === 'ipv4' ? '127.0.0.1' : '::', port = 0, flowlabel = 0 } = options
    this.#family = typeof family?.toLowerCase === 'function' ? family.toLowerCase() : family
    if (!['ipv4', 'ipv6'].includes(this.#family)) {
      throw invalid('ERR_INVALID_ARG_VALUE', "The property 'options.family' is invalid. Received " + inspect(family))
    }
    if (typeof address !== 'string') invalidArgumentType('options.address', 'of type string', address)
    if (!['number', 'string'].includes(typeof port) || !String(port).trim() || !Number.isInteger(+port) ||
        port < 0 || port > 65535) {
      throw Object.assign(new RangeError('Invalid port'), { code: 'ERR_SOCKET_BAD_PORT' })
    }
    checkSocketInteger('options.flowlabel', flowlabel, 0xfffff)
    const host = socketHost(address, this.#family)
    if ('ipv' + isIP(host) !== this.#family) throw failure(Error, 'ERR_INVALID_ADDRESS', 'Invalid socket address')
    this.#address = addressText(host)
    this.#port = Number(port)
    this.#flowlabel = this.#family === 'ipv6' ? flowlabel : 0
  }

  static parse(input) {
    if (typeof input !== 'string') invalidArgumentType('input', 'of type string', input)
    try {
      const { hostname, port } = new URL('http://' + input)
      const ipv6 = hostname.startsWith('[')
      const address = ipv6 ? hostname.slice(1, -1) : hostname
      return new SocketAddress({ address, port: Number(port), family: ipv6 ? 'ipv6' : 'ipv4' })
    } catch {
      return undefined
    }
  }

  static isSocketAddress(input) {
    return !!input && typeof input === 'object' && #address in input
  }

  get address() {
    return this.#address
  }
  get port() {
    return this.#port
  }
  get family() {
    return this.#family
  }
  get flowlabel() {
    return this.#flowlabel
  }
  toJSON() {
    const { address, port, family, flowlabel } = this
    return { address, port, family, flowlabel }
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[SocketAddress]', 'special') ?? this
    return 'SocketAddress ' + nested(this.toJSON(), options)
  }
}

function asAddress(value, family, name = 'address') {
  if (SocketAddress.isSocketAddress(value)) return value
  if (typeof value !== 'string') invalidArgumentType(name, 'of type string', value)
  if (typeof family !== 'string') invalidArgumentType('family', 'of type string', family)
  return new SocketAddress({ family, address: value })
}

export class BlockList {
  #rules = []
  static {
    blockListRules = value => #rules in value ? value.#rules : undefined
    cloneBlockList = value => {
      if (!(#rules in value)) return
      const target = new BlockList()
      target.#rules = value.#rules
      return target
    }
  }
  static PRIVATE_RANGES = Object.freeze([
    '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8',
    '::1/128', '169.254.0.0/16', 'fe80::/10', 'fc00::/7',
  ])

  static isBlockList(input) {
    return !!input && typeof input === 'object' && #rules in input
  }

  get rules() {
    return this.#rules.slice().sort((a, b) => a.order - b.order).map(rule => rule.label)
  }

  get size() {
    return this.#rules.length
  }

  toJSON() {
    return this.rules
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return options?.stylize?.('[BlockList]', 'special') ?? this
    return 'BlockList ' + nested({ rules: this.rules }, options)
  }

  fromJSON(rules) {
    if (typeof rules === 'string') rules = JSON.parse(rules)
    if (!Array.isArray(rules) || rules.some(item => typeof item !== 'string')) {
      invalidArgumentType('data', 'of type string or string[]', rules)
    }
    for (const rule of rules) {
      const parts = /^(Address|Range|Subnet): (IPv[46]) (\S+)$/.exec(rule)
      if (!parts) continue
      const [, kind, family, value] = parts
      if (kind === 'Address') this.addAddress(value, family)
      else if (kind === 'Range') this.addRange(...value.split('-'), family)
      else this.addCIDR(value)
    }
  }

  clear() {
    this.#rules.length = 0
  }

  addAddresses(addresses, family = 'ipv4') {
    if (!Array.isArray(addresses)) invalidArgumentType('addresses', 'an instance of Array', addresses)
    if (typeof family !== 'string') invalidArgumentType('family', 'of type string', family)
    const items = Array.from(addresses, (address, index) => asAddress(address, family, 'addresses[' + index + ']'))
    for (const item of items) this.addAddress(item)
  }

  addCIDRs(items) {
    if (!Array.isArray(items)) invalidArgumentType('cidrs', 'an instance of Array', items)
    const parsed = Array.from(items, (item, index) => {
      if (typeof item !== 'string') invalidArgumentType('cidrs[' + index + ']', 'of type string', item)
      return this.#cidr(item)
    })
    for (const args of parsed) this.addSubnet(...args)
  }

  #cidr(value) {
    if (typeof value !== 'string') invalidArgumentType('cidr', 'of type string', value)
    const slash = value.lastIndexOf('/')
    const address = value.slice(0, slash)
    const length = value.slice(slash + 1)
    const prefix = Number.parseInt(length, 10)
    if (slash < 0 || Number.isNaN(prefix) || String(prefix) !== length) {
      const reason = slash < 0 ? 'must contain a prefix length (e.g. "10.0.0.0/8")' : 'prefix length must be a valid integer'
      throw invalid('ERR_INVALID_ARG_VALUE', "The argument 'cidr' " + reason + '. Received ' + inspect(value))
    }
    return [address, prefix, address.includes(':') ? 'ipv6' : 'ipv4']
  }

  addCIDR(value) {
    this.addSubnet(...this.#cidr(value))
  }

  removeCIDR(value) {
    this.removeSubnet(...this.#cidr(value))
  }

  #remove(type, item, label) {
    const target = type + ': IPv' + item.family.at(-1) + ' ' + label
    const index = this.#rules.findIndex(rule => rule.label === target)
    if (index >= 0) this.#rules.splice(index, 1)
  }
  removeAddress(value, family = 'ipv4') {
    const item = asAddress(value, family)
    const number = numberOf(item.address)
    const index = this.#rules.findIndex(rule => !rule.order && rule.start === number)
    if (index >= 0) this.#rules.splice(index, 1)
  }
  removeSubnet(value, prefix, family = 'ipv4') {
    const item = asAddress(value, family, 'network')
    checkSocketInteger('prefix', prefix, item.family === 'ipv6' ? 128 : 32)
    this.#remove('Subnet', item, item.address + '/' + prefix)
  }
  removeRange(from, to, family = 'ipv4') {
    const item = asAddress(from, family, 'start')
    this.#remove('Range', item, item.address + '-' + asAddress(to, family, 'end').address)
  }

  addAddress(value, family = 'ipv4') {
    const item = asAddress(value, family)
    const number = numberOf(item.address)
    this.#add('Address', item, item.address, number, number)
  }

  addRange(from, to, family = 'ipv4') {
    const first = asAddress(from, family, 'start')
    const last = asAddress(to, family, 'end')
    const begin = numberOf(first.address)
    const end = numberOf(last.address)
    if (first.family !== last.family || begin > end) {
      throw invalid('ERR_INVALID_ARG_VALUE', "The argument 'start' must come before end. Received " + inspect(first))
    }
    this.#add('Range', first, first.address + '-' + last.address, begin, end)
  }

  addSubnet(value, prefix, family = 'ipv4') {
    const item = asAddress(value, family, 'network')
    const bits = item.family === 'ipv6' ? 128 : 32
    checkSocketInteger('prefix', prefix, bits)
    const mask = (1n << BigInt(bits - prefix)) - 1n
    const start = numberOf(item.address) & ~mask
    this.#add('Subnet', item, item.address + '/' + prefix, start, start | mask)
  }

  #add(type, item, label, start, end) {
    const family = item.family
    const order = ['Address', 'Subnet', 'Range'].indexOf(type)
    if (order === 0) {
      const index = this.#rules.findIndex(rule => !rule.order && rule.start === start)
      if (index >= 0) this.#rules.splice(index, 1)
    }
    this.#rules.unshift({ order, family, start, end, label: type + ': IPv' + family.at(-1) + ' ' + label })
  }

  check(value, family = 'ipv4') {
    if (typeof value === 'string' && typeof family === 'string') {
      family = family.toLowerCase() === 'ipv4' ? 'ipv4' : 'ipv6'
      if ('ipv' + isIP(socketHost(value, family)) !== family) return false
    }
    const item = asAddress(value, family)
    const number = numberOf(item.address)
    return this.#rules.some(rule => number >= rule.start && number <= rule.end)
  }
}

constructorNames({ BlockList, SocketAddress })

export function familyOptions() {
  let select = true
  let timeout = 250
  return {
    getDefaultAutoSelectFamily: () => select,
    getDefaultAutoSelectFamilyAttemptTimeout: () => timeout,
    setDefaultAutoSelectFamily(value) {
      if (typeof value !== 'boolean') invalidArgumentType('value', 'of type boolean', value)
      select = value
    },
    setDefaultAutoSelectFamilyAttemptTimeout(value) {
      checkSocketInteger('value', value, 0x7fffffff, 1)
      timeout = Math.max(value, 10)
    },
  }
}
