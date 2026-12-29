import { readFileSync } from 'node:fs'

// 两种文件源共用断言。选项用例只覆盖异步迭代器的拒绝路径，队列用例必须实际收到目录变更。
export function watchCases() {
  const cases = []
  for (const kind of ['options', 'queue', 'poll']) {
    const name = 'parity-watch-' + kind
    const source = readFileSync(new URL('../test/host-contracts/' + name + '.js', import.meta.url), 'utf8')
    const verificationTypes = kind === 'poll' ? {
      'node:fs.watchFile': 'call',
      'node:fs.unwatchFile': 'call',
      'node:process.getActiveResourcesInfo': 'call',
    } : {
      'node:fs.promises.watch': kind === 'queue' ? 'call' : 'error',
      'node:fs/promises.watch': kind === 'queue' ? 'call' : 'error',
    }
    if (kind === 'options') {
      verificationTypes['node:fs.watch'] = 'call'
      verificationTypes['node:process.getActiveResourcesInfo'] = 'call'
    }
    const apis = Object.keys(verificationTypes)
    for (const mode of ['memory', 'files']) {
      const id = 'behavior/watch-' + kind + '-' + mode
      cases.push({
        id, category: 'behavior', filename: id + '.cjs', mode,
        modules: [...new Set(apis.map(key => key.split('.')[0]))],
        apis, verifiedApis: apis, verificationTypes, source: source + "\nreturn 'ok'",
      })
    }
  }
  return cases
}
