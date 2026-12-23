import ipaddr from 'ipaddr.js'

export const isIPv4 = address => typeof address === 'string' && ipaddr.IPv4.isValidFourPartDecimal(address)
export const isIPv6 = address => typeof address === 'string' && ipaddr.IPv6.isValid(address)
export const isIP = address => isIPv4(address) ? 4 : isIPv6(address) ? 6 : 0

function invalid(code, message) {
  return Object.assign(new TypeError(message), { code })
}

function numberOf(address) {
  return ipaddr.parse(address).toByteArray().reduce((number, byte) => (number << 8n) | BigInt(byte), 0n)
}

export class SocketAddress {
  #address
  #port
  #family
  #flowlabel

  constructor({ family = 'ipv4', address, port = 0, flowlabel = 0 } = {}) {
    this.#family = String(family).toLowerCase()
    if (!['ipv4', 'ipv6'].includes(this.#family)) throw invalid('ERR_INVALID_ARG_VALUE', 'Invalid address family')
    address ??= this.#family === 'ipv4' ? '127.0.0.1' : '::'
    if ('ipv' + isIP(address) !== this.#family) throw invalid('ERR_INVALID_ADDRESS', 'Invalid IP address')
    if (!Number.isInteger(+port) || port < 0 || port > 65535) throw invalid('ERR_SOCKET_BAD_PORT', 'Invalid port')
    if (!Number.isInteger(flowlabel) || flowlabel < 0 || flowlabel > 0xfffff) throw new RangeError('Invalid flow label')
    this.#address = ipaddr.parse(address).toString()
    this.#port = Number(port)
    this.#flowlabel = this.#family === 'ipv6' ? flowlabel : 0
  }

  static parse(input) {
    if (typeof input !== 'string') throw invalid('ERR_INVALID_ARG_TYPE', 'Expected address text')
    const parts = /^(?:\[([^\]]+)\]|([\d.]+))(?::(\d+))?$/.exec(input)
    if (!parts) return undefined
    try {
      return new SocketAddress({
        address: parts[1] ?? parts[2], port: parts[3], family: parts[1] ? 'ipv6' : 'ipv4',
      })
    } catch {
      return undefined
    }
  }

  static isSocketAddress(input) {
    return input instanceof SocketAddress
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
}

function asAddress(value, family) {
  return value instanceof SocketAddress ? value : new SocketAddress({ family, address: value })
}

export class BlockList {
  #rules = []

  static isBlockList(input) {
    return input instanceof BlockList
  }

  get rules() {
    return this.#rules.map(rule => rule.label)
  }

  addAddress(value, family) {
    const item = asAddress(value, family)
    const number = numberOf(item.address)
    this.#add('Address', item, item.address, number, number)
  }

  addRange(from, to, family) {
    const first = asAddress(from, family)
    const last = asAddress(to, family)
    const begin = numberOf(first.address)
    const end = numberOf(last.address)
    if (first.family !== last.family || begin > end) throw new RangeError('Invalid range')
    this.#add('Range', first, first.address + '-' + last.address, begin, end)
  }

  addSubnet(value, prefix, family) {
    const item = asAddress(value, family)
    const bits = item.family === 'ipv6' ? 128 : 32
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw new RangeError('Invalid prefix')
    const mask = (1n << BigInt(bits - prefix)) - 1n
    const start = numberOf(item.address) & ~mask
    this.#add('Subnet', item, item.address + '/' + prefix, start, start | mask)
  }

  #add(type, item, label, start, end) {
    const family = item.family
    this.#rules.unshift({ family, start, end, label: type + ': IPv' + family.at(-1) + ' ' + label })
  }

  check(value, family) {
    const item = asAddress(value, family)
    const address = ipaddr.process(item.address)
    const number = numberOf(address.toString())
    return this.#rules.some(rule => rule.family === address.kind() && number >= rule.start && number <= rule.end)
  }
}

export function familyOptions() {
  let select = true
  let timeout = 250
  return {
    getDefaultAutoSelectFamily: () => select,
    getDefaultAutoSelectFamilyAttemptTimeout: () => timeout,
    setDefaultAutoSelectFamily(value) {
      if (typeof value !== 'boolean') throw invalid('ERR_INVALID_ARG_TYPE', 'Expected a boolean')
      select = value
    },
    setDefaultAutoSelectFamilyAttemptTimeout(value) {
      if (!Number.isInteger(value) || value <= 0) throw new RangeError('Invalid timeout')
      timeout = Math.max(value, 10)
    },
  }
}
