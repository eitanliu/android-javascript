import { parse, tokenizer } from 'acorn'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// 只改写最外层末尾的表达式语句。保留源码中的括号、换行、注释和显式返回。
export function execute(source, runModule, host) {
  if (runModule && source.includes('import')) {
    for (const token of tokenizer(source, { ecmaVersion: 'latest' })) {
      if (token.type.label === 'import') return runModule(source, host)
    }
  }
  const program = parse(source, {
    ecmaVersion: 'latest',
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  })
  const last = program.body.findLast(statement => statement.type !== 'EmptyStatement')
  if (last?.type === 'ExpressionStatement') {
    source = source.slice(0, last.start) + ';return ' + source.slice(last.start)
  }
  return host ? new AsyncFunction(host.name, source)(host.target) : new AsyncFunction(source)()
}
