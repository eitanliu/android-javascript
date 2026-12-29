import { parse } from 'acorn'
import { analyze } from 'eslint-scope'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor
const commonParameters = ['exports', 'require', 'module', '__filename', '__dirname']
const quote = JSON.stringify
const nameOf = node => node.name ?? node.value

export function bindingNames(node) {
  if (node.type === 'Identifier') return [node.name]
  if (node.type === 'AssignmentPattern') return bindingNames(node.left)
  if (node.type === 'RestElement') return bindingNames(node.argument)
  if (node.type === 'ObjectPattern') return node.properties.flatMap(item => bindingNames(item.value ?? item))
  if (node.type === 'ArrayPattern') return node.elements.filter(Boolean).flatMap(bindingNames)
  throw new SyntaxError('Unsupported export declaration')
}

// 只替换解析器识别的语法节点，保留字符串、模板文本、注释与嵌套作用域。
function importEdits(program, context, edits, bindings) {
  const reads = new WeakMap()
  const statements = new Set()
  const implicit = edits.find(([start, end, text]) => start === end && text === ';return ')?.[0]
  if (bindings?.size) {
    const manager = analyze(program, { sourceType: 'module', ecmaVersion: 2025, ignoreEval: true })
    const scope = manager.scopes.find(item => item.type === 'module')
    for (const variable of scope.variables) {
      const target = bindings.get(variable.name)
      if (!target || variable.defs[0]?.type !== 'ImportBinding') continue
      for (const ref of variable.references) {
        // 对导入变量赋值仍由局部 const 抛错。读取通过命名空间获取当前值，函数调用不绑定接收者。
        if (!ref.isWrite()) reads.set(ref.identifier, '(0, ' + target + ')')
      }
    }
  }
  const pending = [program]
  while (pending.length) {
    const node = pending.pop()
    if (node.type === 'ExportSpecifier' || node.type === 'ImportDeclaration') continue
    if (node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'SwitchCase') {
      for (const statement of node.body ?? node.consequent) {
        if (statement.type === 'ExpressionStatement' && statement.start !== implicit) statements.add(statement.start)
      }
    }
    if (node.type === 'Property' && node.shorthand && reads.has(node.value)) {
      reads.set(node.value, node.value.name + ': ' + reads.get(node.value))
    }
    if (reads.has(node)) {
      // 语句开头新增的左括号不能与前一行无分号的表达式连成调用。
      const prefix = statements.has(node.start) ? ';' : ''
      edits.push([node.start, node.end, prefix + reads.get(node)])
    }
    if (node.type === 'ImportExpression') edits.push([node.start, node.start + 6, context + '.load'])
    if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      edits.push([node.start, node.end, context + '.meta'])
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child)
      } else if (value?.type) pending.push(value)
    }
  }
}

function applyEdits(source, edits) {
  edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])
  for (const [start, end, text] of edits) source = source.slice(0, start) + text + source.slice(end)
  return source
}

function identifier(source) {
  let name = '__moduleContext'
  while (source.includes(name)) name += '_'
  return name
}

// 未指定类型的源码先按 CommonJS 包装器检查语法，不执行代码。动态 import 本身不改变格式。
export function detectsModule(source) {
  try {
    new Function(...commonParameters, source.replace(/^#![^\n]*/, ''))
    return false
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    try {
      parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
      return true
    } catch (moduleError) {
      if (!(moduleError instanceof SyntaxError)) throw moduleError
      return false
    }
  }
}

export function compileCommonJs(source, context, host) {
  const args = commonParameters.slice()
  const profile = host?.profile
  if (host?.target) args.push(host.name)
  const compile = () => {
    context.sourceMap(source, encodeURI(context.meta.filename), 2)
    const Constructor = host?.suspends ? AsyncFunction : Function
    return new Constructor(...args, source)
  }
  if (!profile && !source.includes('import')) return compile()
  const program = parse(source, { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: !!host?.suspends })
  const name = identifier(source)
  const edits = []
  importEdits(program, name, edits)
  if (!profile && !edits.length) return compile()
  context.sourceMap(source, encodeURI(context.meta.filename), 3)
  const prefix = host?.suspends ? 'return async function(' : 'return function('
  const body = prefix + args.join(',') + '){\n' + applyEdits(source, edits) + '\n}'
  if (profile) return new Function(name, profile.binding, body)(context, profile.hit)
  return new Function(name, body)(context)
}

// require 必须先检查整个静态依赖图，不能在发现异步依赖之前执行其他模块的副作用。
export function moduleRequirements(source, program = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })) {
  const dependencies = program.body.filter(item => item.source).map(item => ({
    name: item.source.value, attributes: importAttributes(item),
  }))
  const pending = [...program.body]
  while (pending.length) {
    const node = pending.pop()
    if (node.type === 'AwaitExpression' || node.type === 'ForOfStatement' && node.await ||
        node.type === 'VariableDeclaration' && node.kind === 'await using') {
      return { dependencies, asynchronous: true }
    }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') continue
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item?.type) pending.push(item)
      } else if (value?.type) pending.push(value)
    }
  }
  return { dependencies, asynchronous: false }
}

function importAttributes(node) {
  if (!node.attributes?.length) return
  return Object.fromEntries(node.attributes.map(item => [nameOf(item.key), item.value.value]))
}

export function executeModule(source, context, script = false, host, synchronous = false, prepared) {
  const tokens = prepared?.tokens ?? []
  const program = prepared?.program ?? parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ranges: true,
    allowReturnOutsideFunction: script,
    onToken: tokens,
  })
  const name = identifier(source)
  const edits = []
  const imports = []
  const exports = new Map()
  const bindings = new Map()
  const references = new Map()
  function member(dep, key) {
    const access = dep + '[' + quote(key) + ']'
    references.set(access, dep + ', ' + quote(key))
    return access
  }
  function dependency(node) {
    const local = name + '_dep' + imports.length
    // vm.Module 的静态依赖在独立的链接阶段已完成解析，不经项目加载器，也不能等待命名空间的 then 导出。
    const load = synchronous || prepared ? name + '.loadSync' : 'await ' + name + '.loadStatic'
    const attributes = importAttributes(node)
    const options = attributes ? ', ' + quote(attributes) : ''
    const args = '(' + quote(node.source.value) + options + ')'
    imports.push('var ' + local + ' = ' + load + args + ';')
    // 环内的函数可能在当前模块走到这条依赖前被调用。此时只实例化目标的绑定，不提前执行正文。
    return '(' + local + ' ?? ' + name + '.early' + args + ')'
  }
  function validate(dep, key, source) {
    // 预链接图已经检查过导出名称。此处读取属性描述符会过早触发循环依赖内的暂时性死区。
    if (prepared) return
    const message = 'Missing export ' + key + ' from ' + source
    imports.push('if (!Object.hasOwn(' + dep + ', ' + quote(key) + ')) throw new SyntaxError(' + quote(message) + ');')
  }
  function publish(key, expression) {
    exports.set(key, expression)
  }

  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      const dep = dependency(node)
      for (const spec of node.specifiers) {
        let value = dep
        if (spec.type !== 'ImportNamespaceSpecifier') {
          const key = spec.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(spec.imported)
          validate(dep, key, node.source.value)
          value = member(dep, key)
          bindings.set(spec.local.name, value)
          value = name + '.initial(' + dep + ', ' + quote(key) + ')'
        } else {
          bindings.set(spec.local.name, dep)
        }
        imports.push('const ' + spec.local.name + ' = ' + value + ';')
      }
      edits.push([node.start, node.end, ''])
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        const decl = node.declaration
        const names = decl.id ? [decl.id.name] : decl.declarations.flatMap(item => bindingNames(item.id))
        for (const key of names) publish(key, key)
        edits.push([node.start, decl.start, ''])
      } else {
        const dep = node.source ? dependency(node) : null
        for (const spec of node.specifiers) {
          const key = nameOf(spec.local)
          if (dep) validate(dep, key, node.source.value)
          publish(nameOf(spec.exported), dep ? member(dep, key) : key)
        }
        edits.push([node.start, node.end, ''])
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      const local = node.declaration.id?.name
      const defaultName = name + '_default'
      const keyword = tokens.find(item => item.start > node.start && item.type.label === 'default')
      edits.push([node.start, keyword.end, local ? '' : 'const ' + defaultName + ' = '])
      publish('default', local ?? defaultName)
    } else if (node.type === 'ExportAllDeclaration') {
      const dep = dependency(node)
      if (node.exported) publish(nameOf(node.exported), dep)
      else imports.push(name + '.all(' + dep + ');')
      edits.push([node.start, node.end, ''])
    }
  }
  if (script) {
    const last = program.body.findLast(item => item.type !== 'EmptyStatement')
    if (last?.type === 'ExpressionStatement') edits.push([last.start, last.start, ';return '])
  }
  importEdits(program, name, edits, bindings)
  const body = applyEdits(source.replace(/^#![^\n]*/, line => ' '.repeat(line.length)), edits)
  // 先声明可见的导出，再链接静态依赖。读取未初始化的词法变量由引擎自身抛出 ReferenceError。
  const declarations = [...exports.keys()].sort().map(key => {
    const local = exports.get(key)
    const expression = bindings.get(local) ?? local
    const reference = references.get(expression)
    if (reference) imports.push(name + '.forward(' + quote(key) + ', ' + reference + ');')
    return name + '.export(' + quote(key) + ', () => ' + expression + ', ' + quote(local) + ');'
  })
  if (context.pause) declarations.push(synchronous ? 'yield;' : 'await ' + name + '.pause;')
  const address = prepared?.address ?? context.meta.url
  context.sourceMap(source, address, imports.length + declarations.length + 3)
  const code = ['"use strict";', ...declarations, ...imports, body, '//# sourceURL=' + address].join('\n')
  const Constructor = synchronous ? context.pause ? GeneratorFunction : Function : AsyncFunction
  if (host?.profile) {
    const { binding, hit } = host.profile
    if (host.target) return new Constructor(name, host.name, binding, code)(context, host.target, hit)
    return new Constructor(name, binding, code)(context, hit)
  }
  if (host) return new Constructor(name, host.name, code)(context, host.target)
  return new Constructor(name, code)(context)
}
