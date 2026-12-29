import { parse } from 'acorn'
import path from 'path-browserify'
import { pathModules } from './paths'

const functionKinds = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

function functionName(node, parent) {
  if (node.id) return node.id.name
  if (parent.type === 'VariableDeclarator') return parent.id.name ?? ''
  if (parent.type === 'AssignmentExpression') {
    const left = parent.left
    const key = left.name ?? (left.computed ? left.property?.value : left.property?.name)
    return typeof key === 'string' || typeof key === 'number' ? String(key) : ''
  }
  if (parent.type === 'ExportDefaultDeclaration') return 'default'
  if (parent.value !== node || !parent.key) return ''
  const name = parent.computed ? parent.key.value : parent.key.name ?? parent.key.value
  if (name == null) return ''
  return ['get', 'set'].includes(parent.kind) ? parent.kind + ' ' + name : String(name)
}

// 区间取自任何宿主调用和模块转换之前的源码。只在被执行的函数体和分支中记录命中。
function instrument(source, module, register) {
  const program = parse(source, {
    ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowReturnOutsideFunction: !module,
  })
  const functions = []
  const edits = []
  const names = new Set()
  const counters = []
  let dynamicScope = false
  function range(start, end) {
    const index = counters.length
    counters.push(0)
    return { startOffset: start, endOffset: end, index }
  }
  function probe(node, target, expression = false) {
    const call = '(' + target.index + ')'
    if (node.type === 'BlockStatement' || node.type === 'Program') {
      let position = node.type === 'Program' ? node.body[0]?.start : node.start + 1
      for (const item of node.body) {
        if (item.directive === undefined) break
        position = item.end
      }
      if (position === undefined) edits.push([node.end, '\n;', call + ';'])
      else edits.push([position, ';', call + ';'])
    } else {
      edits.push([node.start, expression ? '(' : '{', call + (expression ? ',' : ';')])
      edits.push([node.end, expression ? ')' : '}'])
    }
  }
  function visit(node, parent, owner) {
    if (node.type === 'Identifier') names.add(node.name)
    if (node.type === 'WithStatement') dynamicScope = true
    if (node === program || functionKinds.has(node.type)) {
      const entry = range(node.start, node.end)
      owner = { functionName: node === program ? '' : functionName(node, parent), ranges: [entry] }
      functions.push(owner)
      probe(node === program ? node : node.body, entry, node.type === 'ArrowFunctionExpression')
    }
    function branch(body, expression = false) {
      if (!body || body.type === 'FunctionDeclaration') return
      const item = range(body.start, body.end)
      owner.ranges.push(item)
      probe(body, item, expression)
    }
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      branch(node.consequent, node.type === 'ConditionalExpression')
      branch(node.alternate, node.type === 'ConditionalExpression')
    } else if (node.type === 'TryStatement') {
      branch(node.block)
      branch(node.handler?.body)
      branch(node.finalizer)
    } else if (node.type === 'SwitchCase' && node.consequent.length) {
      // 不另包块，保留 case 共享的词法环境及命中后继续执行下一个分支的语义。
      const first = node.consequent[0]
      const item = range(first.start, node.end)
      owner.ranges.push(item)
      edits.push([first.start, ';', '(' + item.index + ');'])
    }
    for (const item of Object.values(node)) {
      if (Array.isArray(item)) {
        for (const child of item) if (child?.type) visit(child, node, owner)
      } else if (item?.type) visit(item, node, owner)
    }
  }
  visit(program)
  // with 能动态拦截任何自由标识符。不能安全插桩时保留原脚本行为。
  if (dynamicScope) return
  // 父区间先于子区间，同一函数中 catch 和 finally 不能排在 try 内部的分支之前。
  for (const item of functions) item.ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset)
  let binding = '__nodeCoverage'
  while (names.has(binding) || source.includes(binding)) binding += '_'
  let offset = 0
  const parts = []
  for (const [position, prefix, call] of edits.sort((a, b) => a[0] - b[0])) {
    parts.push(source.slice(offset, position), prefix)
    if (call) parts.push(binding, call)
    offset = position
  }
  parts.push(source.slice(offset))
  return { binding, source: parts.join(''), hit: register(functions, counters) }
}

// 未启动的模块不进入快照。首次包含未调用函数，其后的快照只交付新增命中。
function collect(script) {
  const { scriptId, url, counters } = script
  const functions = []
  for (const item of script.functions) {
    const count = counters[item.ranges[0].index]
    if (!script.first && !item.ranges.some(row => counters[row.index])) continue
    const ranges = []
    const parents = []
    for (const row of item.ranges) {
      const hits = counters[row.index]
      while (parents.length && row.startOffset >= parents.at(-1).endOffset) parents.pop()
      if (!parents.length || hits !== parents.at(-1).count) {
        const range = { startOffset: row.startOffset, endOffset: row.endOffset, count: hits }
        ranges.push(range)
        parents.push(range)
      }
    }
    functions.push({ functionName: item.functionName, ranges, isBlockCoverage: count > 0 })
  }
  counters.fill(0)
  script.first = false
  if (functions.length) return { scriptId, url, functions }
}

export function createCoverage(fs, system) {
  const enabled = system.coverageDirectory != null
  const directory = enabled ? path.resolve('/', system.coverageDirectory) : undefined
  const scripts = []
  const compiled = new Map()
  let active = enabled
  let stamp = 0
  let pending
  let failure
  function compile(file, source, module) {
    // 非文件钩子的虚拟键可能包含完整 data: 源码，不能作为项目 URL 写入报告。
    if (!active || typeof source !== 'string' || file.startsWith('/@hooks//')) return
    const previous = compiled.get(file)
    if (previous?.source === source && previous.module === module) return previous.profile
    const profile = instrument(source, module, (functions, counters) => {
      let script
      return index => {
        if (!active) return
        if (!script) {
          const root = system.fileRoot
          const logical = root && file.startsWith(root + '/') ? file.slice(root.length) : file
          const url = pathModules.url.pathToFileURL(logical).href
          script = { url, functions, counters, scriptId: String(scripts.length + 1), first: true }
          scripts.push(script)
        }
        counters[index]++
      }
    })
    compiled.set(file, { source, module, profile })
    return profile
  }
  function snapshot() {
    if (!active) return
    const result = scripts.map(collect).filter(Boolean)
    const data = JSON.stringify({ result, timestamp: performance.now() / 1000 })
    stamp = Math.max(Date.now(), stamp + 1)
    const file = path.join(directory, 'coverage-' + (system.sessionId ?? 0) + '-' + stamp + '-0.json')
    if (system.memoryFileSystem) {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(file, data, { flag: 'wx' })
      return
    }
    // 宿主只提供异步文件端口。调用时立即固定快照，按顺序写入并在脚本交付前报告错误。
    pending = (pending ?? Promise.resolve()).then(async () => {
      await fs.promises.mkdir(directory, { recursive: true })
      await fs.promises.writeFile(file, data, { flag: 'wx' })
    }).catch(error => { failure ??= error })
  }
  async function flush() {
    while (pending) {
      const work = pending
      await work
      if (work === pending) pending = undefined
    }
    if (failure) {
      const error = failure
      failure = undefined
      throw error
    }
  }
  const api = {
    takeCoverage() {
      snapshot()
    },
    stopCoverage() {
      active = false
      compiled.clear()
      scripts.length = 0
    },
  }
  return { api, compile, flush, snapshot }
}
