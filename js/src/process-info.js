import { alternateCall, hostOperation } from './host-sync'
import { failure, invalidArgumentType } from './platform-operations'
import { inspect } from 'node-inspect-extracted'

export const usageQueries = new Set(['availableMemory', 'resourceUsage', 'cpuUsage', 'threadCpuUsage'])
export const identityChanges = new Set(['setuid', 'seteuid', 'setgid', 'setegid', 'setgroups', 'initgroups'])

function denied() {
  throw Object.assign(new Error('Host process access denied'), { code: 'ERR_ACCESS_DENIED' })
}

function previousUsage(value) {
  if (!value) return
  for (const key of ['user', 'system']) {
    const sample = value[key]
    if (typeof sample === 'number' && sample >= 0 && sample <= Number.MAX_SAFE_INTEGER) continue
    if (key === 'user' && (typeof value !== 'object' || Array.isArray(value))) {
      invalidArgumentType('prevValue', 'of type object', value)
    }
    const field = 'prevValue.' + key
    // Node 先检查范围，校验失败时重新取值检查类型，再读取构造范围错误所需的值。
    const checked = value[key]
    if (typeof checked !== 'number') invalidArgumentType(field, 'of type number', checked)
    throw failure(RangeError, 'ERR_INVALID_ARG_VALUE',
      "The property '" + field + "' is invalid. Received " + inspect(value[key]))
  }
}

function integer(value, min, max, field) {
  if (typeof value !== 'number') invalidArgumentType(field, 'of type number', value)
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = Number.isInteger(value) ? '>= ' + min + ' && <= ' + max : 'an integer'
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "' + field + '" is out of range. It must be ' + range + '. Received ' + inspect(value))
  }
  return value
}

function credential(value, field) {
  if (typeof value === 'string') return value
  if (typeof value !== 'number') invalidArgumentType(field, 'one of type number or string', value)
  return integer(value, 0, 0xffffffff, field)
}

function identifiers(name, value, extra) {
  if (name === 'setgroups') {
    if (!Array.isArray(value)) invalidArgumentType('groups', 'an instance of Array', value)
    const groups = []
    for (let i = 0; i < value.length; i++) groups.push(credential(value[i], 'groups[' + i + ']'))
    return [groups]
  }
  if (name === 'initgroups') return [credential(value, 'user'), credential(extra, 'extraGroup')]
  return [credential(value, 'id')]
}

function priorityError(method, { code, errno, message }) {
  const syscall = 'uv_os_' + method.toLowerCase()
  const info = { code, errno: -errno, message, syscall }
  const text = 'A system error occurred: ' + syscall + ' returned ' + code + ' (' + message + ')'
  throw Object.assign(failure(Error, 'ERR_SYSTEM_ERROR', text), {
    name: 'SystemError', errno: info.errno, syscall, info,
  })
}

function installPriority(process, os, request, changePriority) {
  let priority = os.getPriority()
  function target(pid, method) {
    integer(pid, -0x80000000, 0x7fffffff, 'pid')
    if (pid === 0 || pid === process.pid) return
    const code = pid < 0 ? 'EINVAL' : 'ESRCH'
    priorityError(method, { code, errno: os.constants.errno[code], message: pid < 0 ? 'invalid argument' : 'no such process' })
  }
  async function apply(method, value) {
    const result = await request('processControl', [method, value]).promise
    if (result.code) priorityError(method, result)
    priority = result.priority
  }
  os.getPriority = pid => {
    if (pid === undefined) pid = 0
    target(pid, 'getPriority')
    return priority
  }
  if (changePriority) {
    alternateCall(os.getPriority, async (pid = 0) => {
      target(pid, 'getPriority')
      await apply('getPriority')
      return priority
    })
  }
  function setPriority(pid, value) {
    if (value === undefined) {
      value = pid
      pid = 0
    }
    integer(pid, -0x80000000, 0x7fffffff, 'pid')
    integer(value, -20, 19, 'priority')
    target(pid, 'setPriority')
    if (!changePriority) denied()
    return apply('setPriority', value)
  }
  os.setPriority = changePriority ? hostOperation('setPriority', setPriority) : setPriority
}

// Worker 只能读取掩码。其余影响整个进程的操作在参数校验之前拒绝，不进入宿主调用。
function workerProcess(process) {
  const query = process.umask
  const unsupported = name => failure(TypeError, 'ERR_WORKER_UNSUPPORTED_OPERATION', name + ' is not supported in workers')
  for (const name of ['abort', 'chdir', ...identityChanges]) {
    function unavailableInWorker() {
      throw unsupported('process.' + name + '()')
    }
    Object.defineProperty(unavailableInWorker, 'name', { value: 'unavailableInWorker' })
    unavailableInWorker.disabled = true
    process[name] = unavailableInWorker
  }
  process.umask = function wrappedUmask(mask) {
    if (mask !== undefined) throw unsupported('Setting process.umask()')
    return query()
  }
}

// 读写授权相互独立，宿主只接收本应用的操作和目标值，不接收原生 PID。
export function processInfo(process, os, request, { identity, resources, changeIdentity, changePriority, worker }) {
  for (const field of ['uid', 'gid', 'euid', 'egid', 'groups']) {
    process['get' + field] = () => {
      if (identity?.[field] === undefined) denied()
      return field === 'groups' ? identity.groups.slice() : identity[field]
    }
  }
  for (const name of identityChanges) {
    function update(value, extra) {
      const args = identifiers(name, value, extra)
      if (!changeIdentity) denied()
      return request('processControl', [name, ...args]).promise.then(result => {
        if (result.code) {
          throw Object.assign(new Error(result.code + ', ' + result.message), {
            code: result.code, errno: result.errno, syscall: name,
          })
        }
        if (result.identity) Object.assign(identity, result.identity)
      }, error => {
        if (error.message === 'ERR_UNKNOWN_CREDENTIAL') error.code = error.message
        throw error
      })
    }
    process[name] = changeIdentity ? hostOperation(name, update) : update
    Object.defineProperty(process[name], 'length', { configurable: true, value: name === 'initgroups' ? 2 : 1 })
  }
  installPriority(process, os, request, changePriority)
  if (worker) workerProcess(process)
  if (resources) process.memoryUsage = hostOperation('memoryUsage', () => request('usage', ['memoryUsage']).promise)
  process.memoryUsage.rss = resources ? hostOperation('rss', () => request('usage', ['rss']).promise) : denied
  for (const name of usageQueries) {
    const cpu = name === 'cpuUsage' || name === 'threadCpuUsage'
    if (!resources) {
      process[name] = cpu ? previous => {
        previousUsage(previous)
        denied()
      } : denied
      continue
    }
    process[name] = hostOperation(name, async previous => {
      if (cpu) previousUsage(previous)
      const current = await request('usage', [name]).promise
      if (!cpu || !previous) return current
      return { user: current.user - previous.user, system: current.system - previous.system }
    })
    if (cpu) Object.defineProperty(process[name], 'length', { value: 1 })
  }
}
