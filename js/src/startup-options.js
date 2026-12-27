import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'

// 启动配置和公开的 process.execArgv 是两份不同的值。脚本修改公开数组不能改变后续 Worker 的默认参数。
const startup = new WeakMap()

// 仅接受脚本命令和显式 Worker 环境中已实现的警告开关。环境参数不进入 execArgv 或宿主命令行。
const warningFlags = new Set(['--warnings', '--no-warnings'])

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
  let silent = false
  for (const token of text?.match(/"[^"]*"|\S+/g) ?? []) {
    const name = canonical(token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token)
    if (!warningFlags.has(name)) {
      throw Object.assign(new Error(name + ' is not allowed in NODE_OPTIONS'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    silent = name === '--no-warnings'
  }
  return silent
}

export function workerEnvironmentWarnings(owner, env) {
  if (!env) return startup.get(owner).environmentSilent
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

export function configureArguments(owner, argv, environmentSilent = false) {
  let silent = environmentSilent
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--' || flag === '-e' || flag === '--eval') break
    if (['--import', '-r', '--require', '-C', '--conditions'].includes(flag)) i++
    else if (/^--no[-_]warnings(?:=|$)/.test(flag)) silent = true
    else if (/^--warnings(?:=|$)/.test(flag)) silent = false
  }
  if (silent) {
    Object.defineProperty(owner, 'noProcessWarnings', { value: true, enumerable: true, configurable: true })
  } else if (startup.get(owner)?.silent) {
    delete owner.noProcessWarnings
  }
  owner.execArgv = argv.slice()
  startup.set(owner, { argv: argv.slice(), silent, environmentSilent })
}

export function warningsSuppressed(owner) {
  return startup.get(owner)?.silent
}
