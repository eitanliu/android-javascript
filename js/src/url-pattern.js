import { URLPattern as Pattern } from 'urlpattern-polyfill/urlpattern'

const parts = ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash']
const members = ['baseURL', ...parts].sort()
const resultKeys = ['inputs', ...parts].sort()
const patterns = new WeakMap()

function error(code, message) {
  throw Object.assign(new TypeError(message), { code })
}

function instance(value) {
  const pattern = patterns.get(value)
  if (!pattern) throw new TypeError('Illegal invocation')
  return pattern
}

// WebIDL 按字段名称顺序读取字典，缺省字段不能作为 undefined 出现在 exec 的 inputs 中。
function inputValue(input, constructor) {
  if (input == null) return {}
  if (typeof input === 'string') return input
  if (typeof input !== 'object') {
    error('ERR_INVALID_ARG_TYPE', constructor ? 'Input must be an object or a string' :
      'URLPattern input needs to be a string or an object')
  }
  const fields = {}
  for (const name of members) {
    const value = input[name]
    if (value !== undefined) fields[name] = ''.concat(value).toWellFormed()
  }
  return fields
}

export function URLPattern(...args) {
  if (!new.target) error('ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without \x60new\x60')
  const input = inputValue(args[0], true)
  const explicitBase = args.length >= 3 || typeof args[1] === 'string'
  const options = args[explicitBase ? 2 : 1]
  if (explicitBase && args[1] != null && typeof args[1] !== 'string') {
    error('ERR_INVALID_ARG_TYPE', 'second argument must be a string')
  }
  if (options != null && typeof options !== 'object') {
    error('ERR_INVALID_ARG_TYPE', explicitBase ? 'options must be an object' : 'second argument must be a string or object')
  }
  const settings = { ignoreCase: Boolean(options?.ignoreCase) }
  try {
    const pattern = explicitBase ? new Pattern(input, String(args[1]), settings) : new Pattern(input, settings)
    patterns.set(this, pattern)
  } catch {
    error('ERR_INVALID_URL_PATTERN', 'Failed to construct URLPattern')
  }
}

function match(receiver, args, name) {
  const pattern = instance(receiver)
  const input = inputValue(args[0], false)
  const base = args[1]
  if (base != null && typeof base !== 'string') error('ERR_INVALID_ARG_TYPE', 'baseURL must be a string')
  if (base !== undefined && typeof input !== 'string') {
    error('ERR_OPERATION_FAILED', 'Failed to ' + name + ' URLPattern')
  }
  const result = base === undefined ? pattern[name](input) : pattern[name](input, String(base))
  if (name === 'test' || result === null) return result
  const output = Object.create(null)
  for (const key of resultKeys) {
    const part = result[key]
    output[key] = key === 'inputs' ? part : { groups: part.groups, input: part.input }
  }
  return output
}

Object.defineProperty(URLPattern.prototype, Symbol.toStringTag, { value: 'URLPattern', configurable: true })
for (const name of [...parts, 'hasRegExpGroups']) {
  Object.defineProperty(URLPattern.prototype, name, {
    enumerable: true,
    get() {
      return instance(this)[name]
    },
  })
}
Object.assign(URLPattern.prototype, {
  exec(...args) {
    return match(this, args, 'exec')
  },
  test(...args) {
    return match(this, args, 'test')
  },
})
