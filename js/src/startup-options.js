import { invalidArgumentType } from './platform-operations'

// 启动配置和公开的 process.execArgv 是两份不同的值。脚本修改公开数组不能改变后续 Worker 的默认参数。
const startup = new WeakMap()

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

export function configureArguments(owner, argv) {
  let silent = false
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
  startup.set(owner, { argv: argv.slice(), silent })
}

export function warningsSuppressed(owner) {
  return startup.get(owner)?.silent
}
