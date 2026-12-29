import { constructorNames } from './properties'
import { invalidArgumentType } from './platform-operations'

// 与 Node 拒绝未知标志时一致，写入诊断并返回 undefined。AndroidX 不允许应用修改 V8 启动标志。
function setFlagsFromString(flags) {
  if (typeof flags !== 'string') invalidArgumentType('flags', 'of type string', flags)
  if (flags.trim()) process.stderr.write('Error: V8 flags are unavailable in this JavaScript engine\n')
}

const snapshotError = 'ERR_NOT_BUILDING_SNAPSHOT'

class SnapshotBuildError extends Error {
  constructor() {
    super('Operation cannot be invoked when not building startup snapshot')
    this.code = snapshotError
    // 保持引擎惰性生成的真实调用帧和自定义栈，只给默认错误首行添加 Node 错误码。
    const stack = Object.getOwnPropertyDescriptor(this, 'stack')
    if (!stack?.configurable || !stack.get || !stack.set) return
    const header = 'Error: ' + this.message
    let pending = true
    Object.defineProperty(this, 'stack', {
      configurable: true,
      get() {
        const value = stack.get.call(this)
        if (!pending) return value
        pending = false
        if (typeof value !== 'string' || (value !== header && !value.startsWith(header + '\n'))) return value
        const formatted = 'Error [' + this.code + ']' + value.slice('Error'.length)
        stack.set.call(this, formatted)
        return formatted
      },
      set(value) {
        pending = false
        stack.set.call(this, value)
      },
    })
  }

  get ['constructor']() {
    return Error
  }

  toString() {
    return this.name + ' [' + snapshotError + ']: ' + this.message
  }
}

// 系统引擎交付的是已启动的会话。Node 24 直接读取快照构建标志字节，普通执行时返回数字 0。
function isBuildingSnapshot() {
  return 0
}

// 构建状态检查先于回调参数校验。普通会话不登记回调，也不持有调用方的数据。
function addDeserializeCallback(callback, data) {
  throw new SnapshotBuildError()
}

function addSerializeCallback(callback, data) {
  throw new SnapshotBuildError()
}

function setDeserializeMainFunction(callback, data) {
  throw new SnapshotBuildError()
}

const startupSnapshot = {
  addDeserializeCallback,
  addSerializeCallback,
  setDeserializeMainFunction,
  isBuildingSnapshot,
}
constructorNames(startupSnapshot)

export const v8Runtime = { startupSnapshot, setFlagsFromString }
