import { hostOperation } from './host-sync'

export const usageQueries = new Set(['availableMemory', 'resourceUsage', 'cpuUsage', 'threadCpuUsage'])

function denied() {
  throw Object.assign(new Error('Host process access denied'), { code: 'ERR_ACCESS_DENIED' })
}

function previousUsage(value) {
  if (!value) return
  for (const key of ['user', 'system']) {
    if (typeof value[key] !== 'number' || Array.isArray(value)) {
      throw Object.assign(new TypeError('Invalid previous CPU usage'), { code: 'ERR_INVALID_ARG_TYPE' })
    }
    if (!Number.isFinite(value[key]) || value[key] < 0 || value[key] > Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new RangeError('Invalid previous CPU usage'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
  }
}

// 明确授权后只读取宿主应用的身份与计数器。逻辑 PID 仍不能用于查询任意系统进程。
export function processInfo(process, os, request, { identity, resources }) {
  for (const field of ['uid', 'gid', 'euid', 'egid', 'groups']) {
    process['get' + field] = () => {
      if (identity?.[field] === undefined) denied()
      return field === 'groups' ? identity.groups.slice() : identity[field]
    }
  }
  if (identity?.uid !== undefined) {
    const userInfo = os.userInfo
    os.userInfo = options => ({ ...userInfo(options), uid: identity.uid, gid: identity.gid })
  }
  if (resources) process.memoryUsage = hostOperation('memoryUsage', () => request('usage', ['memoryUsage']).promise)
  process.memoryUsage.rss = resources ? hostOperation('rss', () => request('usage', ['rss']).promise) : denied
  for (const name of usageQueries) {
    if (!resources) {
      process[name] = denied
      continue
    }
    process[name] = hostOperation(name, async previous => {
      const cpu = name === 'cpuUsage' || name === 'threadCpuUsage'
      if (cpu) previousUsage(previous)
      const current = await request('usage', [name]).promise
      if (!cpu || !previous) return current
      return { user: current.user - previous.user, system: current.system - previous.system }
    })
  }
}
