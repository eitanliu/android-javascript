import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

// 启动配置和公开的 process.execArgv 是两份不同的值。脚本修改公开数组不能改变后续 Worker 的默认参数。
const startup = new WeakMap()

// 仅接受脚本命令和显式 Worker 环境中已实现的警告开关。环境参数不进入 execArgv 或宿主命令行。
const warningProperties = new Map([
  ['throw-deprecation', 'throwDeprecation'],
  ['deprecation', 'noDeprecation'],
  ['trace-warnings', 'traceProcessWarnings'],
  ['warnings', 'noProcessWarnings'],
  ['trace-deprecation', 'traceDeprecation'],
])
const warningFlags = new Set([...warningProperties.keys()].flatMap(key => ['--' + key, '--no-' + key]))

function canonical(flag) {
  return flag.split('=', 1)[0].replaceAll('_', '-')
}

class NodeEnvironmentFlagsSet extends Set {
  add() {
    return this
  }
  delete() {
    return false
  }
  clear() {}
  has(name) {
    if (typeof name !== 'string') return false
    // 与 Node 一致，仅带前导短横线的查询忽略等号后的值。
    return warningFlags.has(name.startsWith('-') ? canonical(name) : '--' + name.replaceAll('_', '-'))
  }
  get size() {
    return warningFlags.size
  }
  values() {
    return warningFlags.values()
  }
  entries() {
    return warningFlags.entries()
  }
  forEach(callback, thisArg = undefined) {
    for (const name of warningFlags) Reflect.apply(callback, thisArg, [name, name, this])
  }
}
constructorNames({ NodeEnvironmentFlagsSet })
for (const key of ['keys', Symbol.iterator]) {
  Object.defineProperty(NodeEnvironmentFlagsSet.prototype, key, { value: NodeEnvironmentFlagsSet.prototype.values })
}
Object.freeze(NodeEnvironmentFlagsSet.prototype)
Object.freeze(NodeEnvironmentFlagsSet)

export function allowedEnvironmentFlags() {
  return Object.freeze(new NodeEnvironmentFlagsSet())
}

export function environmentWarnings(text) {
  const flags = []
  for (const token of text?.match(/"[^"]*"|\S+/g) ?? []) {
    const name = canonical(token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token)
    if (!warningFlags.has(name)) {
      throw Object.assign(new Error(name + ' is not allowed in NODE_OPTIONS'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    flags.push(name)
  }
  return flags
}

export function isWarningOption(flag) {
  return warningFlags.has(canonical(flag))
}

export function workerEnvironmentWarnings(owner, env) {
  if (!env) return startup.get(owner).environment
  try {
    return environmentWarnings(env.NODE_OPTIONS)
  } catch (error) {
    throw Object.assign(new Error('Initiated Worker with invalid NODE_OPTIONS env variable: ' + error.message), {
      code: 'ERR_WORKER_INVALID_EXEC_ARGV',
    })
  }
}

export function workerArguments(owner, value) {
  if (value == null) return startup.get(owner).argv.slice()
  if (!Array.isArray(value)) invalidArgumentType('options.execArgv', 'an instance of Array', value)
  const args = []
  for (let i = 0; i < value.length; i++) {
    const flag = String(value[i])
    if (flag === '--' || !flag.startsWith('-')) break
    args.push(flag)
    if (['-e', '--eval', '-r', '--require', '--import', '-C', '--conditions'].includes(flag) && i + 1 < value.length) {
      args.push(String(value[++i]))
    }
  }
  return args
}

export function configureArguments(owner, argv, environment = []) {
  const active = new Set()
  function apply(flag) {
    const name = canonical(flag)
    if (!warningFlags.has(name)) return
    const negative = name.startsWith('--no-')
    const property = warningProperties.get(name.slice(negative ? 5 : 2))
    if (negative === property.startsWith('no')) active.add(property)
    else active.delete(property)
  }
  for (const flag of environment) apply(flag)
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--' || flag === '-e' || flag === '--eval') break
    if (['--import', '-r', '--require', '-C', '--conditions'].includes(flag)) i++
    else apply(flag)
  }
  for (const property of warningProperties.values()) {
    if (active.has(property)) {
      Object.defineProperty(owner, property, { value: true, enumerable: true, configurable: true, writable: false })
    } else if (startup.get(owner)?.active.has(property)) delete owner[property]
  }
  owner.execArgv = argv.slice()
  startup.set(owner, { argv: argv.slice(), active, environment })
}

export function warningsSuppressed(owner) {
  return startup.get(owner)?.active.has('noProcessWarnings')
}
