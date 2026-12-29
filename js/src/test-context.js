import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from './platform-operations'

const emptyTags = Object.freeze([])
let warned = false

// 标签按父级到子级的声明顺序合并，事件和上下文复用同一份只读列表。
export function testTags(inherited = emptyTags, input) {
  if (input === undefined) return inherited
  if (!Array.isArray(input)) invalidArgumentType('options.tags', 'an instance of Array', input)
  if (!input.length) return inherited
  if (!warned) {
    warned = true
    process.emitWarning('Test tags is an experimental feature and might change at any time', 'ExperimentalWarning')
  }
  const values = new Set(inherited)
  for (let i = 0; i < input.length; i++) {
    const key = 'options.tags[' + i + ']'
    const tag = input[i]
    if (typeof tag !== 'string') invalidArgumentType(key, 'of type string', tag)
    const lower = tag.toLowerCase()
    let reason
    if (!tag) reason = 'must not be empty'
    else if (/[\t-\r &!()|*]/.test(tag)) {
      reason = 'contains a forbidden character. Tags must not contain whitespace, operator characters (&, |, !, (, ), *), ' +
        "or be the reserved words 'and', 'or', or 'not'"
    } else if (['and', 'or', 'not'].includes(lower)) {
      reason = "must not be the reserved word 'and', 'or', or 'not'"
    }
    if (reason) throw failure(TypeError, 'ERR_INVALID_ARG_VALUE', "The property '" + key + "' " + reason + '. Received ' + inspect(tag))
    values.add(lower)
  }
  return Object.freeze([...values])
}

// 过滤掉的测试不产生执行、跳过或统计事件。只有显式 skip 才会报告跳过。
export function selectOnly(group) {
  if (group.report?.filterOnly === false || group.options.only || group.hasOnlyTests) return true
  return group.options.only !== false && !group.parent.runOnlySubtests && !group.parent.hasOnlyTests
}
