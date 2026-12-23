import { parse } from 'acorn'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const quote = JSON.stringify
const nameOf = node => node.name ?? node.value

function bindingNames(node) {
  if (node.type === 'Identifier') return [node.name]
  if (node.type === 'AssignmentPattern') return bindingNames(node.left)
  if (node.type === 'RestElement') return bindingNames(node.argument)
  if (node.type === 'ObjectPattern') return node.properties.flatMap(item => bindingNames(item.value ?? item))
  if (node.type === 'ArrayPattern') return node.elements.filter(Boolean).flatMap(bindingNames)
  throw new SyntaxError('Unsupported export declaration')
}

// 只替换解析器识别的语法节点，保留字符串、模板文本、注释与嵌套作用域。
function importEdits(program, context, edits) {
  const pending = [program]
  while (pending.length) {
    const node = pending.pop()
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

export function compileCommonJs(source, context, host) {
  const args = ['exports', 'require', 'module', '__filename', '__dirname']
  if (host) args.push(host.name)
  const compile = () => {
    context.sourceMap(source, encodeURI(context.meta.filename), 2)
    const Constructor = host?.suspends ? AsyncFunction : Function
    return new Constructor(...args, source)
  }
  if (!source.includes('import')) return compile()
  const program = parse(source, { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: !!host?.suspends })
  const name = identifier(source)
  const edits = []
  importEdits(program, name, edits)
  if (!edits.length) return compile()
  context.sourceMap(source, encodeURI(context.meta.filename), 3)
  const prefix = host?.suspends ? 'return async function(' : 'return function('
  return new Function(name, prefix + args.join(',') + '){\n' + applyEdits(source, edits) + '\n}')(context)
}

export async function executeModule(source, context, script = false, host) {
  const tokens = []
  const program = parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowReturnOutsideFunction: script,
    onToken: tokens,
  })
  const name = identifier(source)
  const edits = []
  const imports = []
  const exports = []
  function dependency(specifier) {
    const local = name + '_dep' + imports.length
    imports.push('const ' + local + ' = await ' + name + '.load(' + quote(specifier) + ');')
    return local
  }
  function publish(key, expression) {
    exports.push(name + '.export(' + quote(key) + ', () => ' + expression + ');')
  }

  for (const node of program.body) {
    if (node.type === 'ImportDeclaration') {
      const dep = dependency(node.source.value)
      for (const spec of node.specifiers) {
        let value = dep
        if (spec.type !== 'ImportNamespaceSpecifier') {
          const key = spec.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(spec.imported)
          const message = 'Missing export ' + key + ' from ' + node.source.value
          imports.push('if (!Object.hasOwn(' + dep + ', ' + quote(key) + ')) throw new SyntaxError(' + quote(message) + ');')
          value += '[' + quote(key) + ']'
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
        const dep = node.source ? dependency(node.source.value) : null
        for (const spec of node.specifiers) {
          const key = nameOf(spec.local)
          publish(nameOf(spec.exported), dep ? dep + '[' + quote(key) + ']' : key)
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
      const dep = dependency(node.source.value)
      if (node.exported) publish(nameOf(node.exported), dep)
      else exports.push(name + '.all(' + dep + ');')
      edits.push([node.start, node.end, ''])
    }
  }
  if (script) {
    const last = program.body.findLast(item => item.type !== 'EmptyStatement')
    if (last?.type === 'ExpressionStatement') edits.push([last.start, last.start, ';return '])
  }
  importEdits(program, name, edits)
  const body = applyEdits(source.replace(/^#![^\n]*/, line => ' '.repeat(line.length)), edits)
  context.sourceMap(source, context.meta.url, imports.length + exports.length + 3)
  const code = ['"use strict";', ...imports, ...exports, body, '//# sourceURL=' + context.meta.url].join('\n')
  if (host) return new AsyncFunction(name, host.name, code)(context, host.target)
  return new AsyncFunction(name, code)(context)
}
