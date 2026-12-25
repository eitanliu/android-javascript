import { diagnostics } from './channels'
import { performance } from './diagnostics'

const listeners = new Set()
const sources = ['debug', 'error', 'info', 'log', 'warn']
const subscriptions = sources.map(name => ['console.' + name, values => publish(name, values)])

function publish(method, values, context) {
  if (!listeners.size || !values.length) return
  const type = method === 'warn' ? 'warning' : method
  const timestamp = Date.now()
  for (const listener of [...listeners]) listener(type, values, timestamp, context)
}

// 旧版 Console 域按参数拼接文本，不展开 console.log 的格式化占位符。递归数组中的循环项按空串处理。
function messageValue(value, arrays) {
  if (typeof value === 'bigint') return value + 'n'
  if (typeof value === 'function') return Function.prototype.toString.call(value)
  if (value === null || typeof value !== 'object') return String(value)
  if (value instanceof Error) return Error.prototype.toString.call(value)
  if (value instanceof Date) return Date.prototype.toString.call(value)
  if (value instanceof RegExp) return RegExp.prototype.toString.call(value)
  if (!Array.isArray(value)) return Object.prototype.toString.call(value)
  if (arrays.has(value)) return ''
  arrays.add(value)
  try {
    const parts = []
    for (let index = 0; index < value.length; index++) {
      const item = value[index]
      parts.push(item == null ? '' : messageValue(item, arrays))
    }
    return parts.join(',')
  } finally {
    arrays.delete(value)
  }
}

export function consoleMessage(type, values) {
  const level = type === 'assert' ? 'error' : ['debug', 'info', 'warning', 'error'].includes(type) ? type : 'log'
  const arrays = new Set()
  const text = values.map(value => messageValue(value, arrays)).join(' ')
  return { source: 'console-api', level, text }
}

// 只订阅正在观察的会话。最后一个观察者离开时取消诊断通道的订阅，不替换全局控制台。
export function subscribeConsole(listener) {
  if (!listeners.size) {
    for (const [name, accept] of subscriptions) diagnostics.subscribe(name, accept)
  }
  listeners.add(listener)
  return () => {
    if (!listeners.delete(listener) || listeners.size) return
    for (const [name, accept] of subscriptions) diagnostics.unsubscribe(name, accept)
  }
}

// inspector.console 仅向当前 isolate 的观察者发送通知，不写 stdout 或 stderr。
function createConsole(context) {
  const counts = new Map()
  const timers = new Map()
  const api = {}
  for (const name of [...sources, 'dir', 'dirxml', 'table']) {
    api[name] = (...args) => publish(name, args, context)
  }
  return Object.assign(api, {
    trace(...args) {
      publish('trace', args.length ? args : ['console.trace'], context)
    },
    group(...args) {
      publish('startGroup', args.length ? args : ['console.group'], context)
    },
    groupCollapsed(...args) {
      publish('startGroupCollapsed', args.length ? args : ['console.groupCollapsed'], context)
    },
    groupEnd(...args) {
      publish('endGroup', args.length ? args : ['console.groupEnd'], context)
    },
    clear(...args) {
      publish('clear', args.length ? args : ['console.clear'], context)
    },
    assert(condition = false, ...args) {
      if (!condition) publish('assert', args.length ? args : ['console.assert'], context)
    },
    count(label = 'default') {
      const key = String(label)
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      publish('count', [key + ': ' + count], context)
    },
    countReset(label = 'default') {
      counts.delete(String(label))
    },
    time(label = 'default') {
      const key = String(label)
      if (!timers.has(key)) timers.set(key, performance.now())
    },
    timeLog(label = 'default', ...args) {
      const key = String(label)
      if (timers.has(key)) publish('log', [key + ': ' + (performance.now() - timers.get(key)) + ' ms', ...args], context)
    },
    timeEnd(label = 'default') {
      const key = String(label)
      if (!timers.has(key)) return
      const elapsed = performance.now() - timers.get(key)
      timers.delete(key)
      publish('timeEnd', [key + ': ' + elapsed + ' ms'], context)
    },
  })
}

export const inspectorConsole = createConsole()
let contextId = 0
inspectorConsole.context = name => createConsole((name || 'anonymous') + '#' + ++contextId)
