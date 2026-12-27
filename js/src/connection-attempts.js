import { inspect } from 'node-inspect-extracted'
import { addressText, isIP } from './addresses'
import { sessionBuiltin } from './bindings'
import { failure, invalidArgumentType } from './platform-operations'

const invalidIP = ip => failure(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + ip)

// 字面地址不经过解析器。脚本给出的名称和数字候选必须再由宿主逐项授权。
export function connectionLookup(options, host, port, automatic) {
  const type = isIP(host)
  if (type) return { family: type, all: false }
  const { lookup } = options
  if (lookup != null && typeof lookup !== 'function') invalidArgumentType('options.lookup', 'of type function', lookup)
  const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
  const fixed = family === 4 || family === 6
  const hints = options.hints || (fixed ? 0 : NODE_DNS_CODES.ADDRCONFIG)
  if (!lookup) {
    if (family != null && ![0, 4, 6].includes(family)) {
      throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.family' must be one of: 0, 4, 6. Received " + inspect(family))
    }
    if (typeof hints !== 'number') invalidArgumentType('options.hints', 'of type number', hints)
    const { V4MAPPED, ADDRCONFIG, ALL } = NODE_DNS_CODES
    if (hints & ~(V4MAPPED | ADDRCONFIG | ALL)) {
      throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'hints' is invalid. Received " + (hints >>> 0))
    }
  }
  const all = !fixed && !options.localAddress && automatic
  const settings = { family, hints }
  if (all) settings.all = true
  function resolve(socket) {
    let complete, fail
    const result = new Promise((accept, reject) => {
      complete = accept
      fail = reject
    })
    let called = false
    // lookup 同步抛出的异常仍由 connect 的调用方接收，回调错误走套接字 error 事件。
    lookup(host, settings, (error, value, version) => {
      if (called || socket.destroyed) return
      called = true
      if (error) {
        socket.emit('lookup', error, all ? undefined : value, all ? undefined : version, host)
        fail(error)
        return
      }
      const entries = all ? value : [{ address: value, family: version }]
      const addresses = []
      for (const { address, family } of entries) {
        socket.emit('lookup', error, address, family, host)
        if (socket.destroyed) return
        if (isIP(address) && (family === 4 || family === 6)) addresses.push(address)
      }
      if (addresses.length) complete(addresses)
      else {
        const first = entries[0]
        if (!isIP(first?.address)) fail(invalidIP(first?.address))
        else fail(Object.assign(failure(RangeError, 'ERR_INVALID_ADDRESS_FAMILY',
          'Invalid address family: ' + first.family + ' ' + host + ':' + port), { host, port }))
      }
    })
    return result
  }
  return { family: fixed ? family : 0, all, resolve: lookup && resolve }
}

// 尝试开始时还看不到本条地址。失败回调与最终错误必须指向同一个 Error 对象。
export function connectionAttempts(socket, host, port, systemLookup) {
  const errors = []
  let multiple = false
  let failed = false
  function progress(event) {
    if (socket.destroyed) return
    const { family, code } = event
    const address = family === 6 && !event.address.includes('%') ? addressText(event.address) : event.address
    if (!code) {
      failed = false
      if (systemLookup) {
        socket.emit('lookup', null, address, family, host)
        if (socket.destroyed) return
      }
      if (event.multiple && !multiple) socket.autoSelectFamilyAttemptedAddresses = []
      multiple = event.multiple
      // 单地址先通知再检查。多地址的阻止项直接记失败，不占用实际尝试列表。
      if (!multiple) socket.emit('connectionAttempt', address, port, family)
      if (socket.blockList?.check(address, 'ipv' + family)) {
        const error = failure(Error, 'ERR_IP_BLOCKED', 'IP(' + address + ') is blocked by net.BlockList')
        failed = true
        errors.push(error)
        if (multiple) socket.emit('connectionAttemptFailed', address, port, family, error)
        return false
      }
      if (multiple) {
        socket.emit('connectionAttempt', address, port, family)
        socket.autoSelectFamilyAttemptedAddresses.push(address + ':' + port)
      }
      return
    }
    failed = true
    const errno = sessionBuiltin('node:os').constants.errno[code]
    const error = Object.assign(new Error('connect ' + code + ' ' + address + ':' + port), {
      errno: errno && -errno, code, syscall: 'connect', address, port,
    })
    errors.push(error)
    if (!multiple) socket.connecting = false
    if (event.timeout) socket.emit('connectionAttemptTimeout', address, port, family)
    else socket.emit('connectionAttemptFailed', address, port, family, error)
  }
  function reject(error) {
    if (!failed) {
      if (systemLookup && error.code === 'ENOTFOUND' && !socket.destroyed) {
        const lookup = Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), {
          code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: host, errno: -3008,
        })
        socket.emit('lookup', lookup, undefined, undefined, host)
        throw lookup
      }
      throw error
    }
    if (multiple) throw Object.assign(new AggregateError(errors), { code: errors[0].code })
    throw errors[0]
  }
  return { progress, reject }
}
