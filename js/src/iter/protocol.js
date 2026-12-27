// 压缩转换自行处理输入结束，普通有状态转换由管道交付末尾的 null。
const validatedTransform = Symbol('kValidatedTransform')

export function codecTransform(transform) {
  return { __proto__: null, [validatedTransform]: true, transform }
}

export function isCodecTransform(value) {
  return value?.[validatedTransform] === true
}
