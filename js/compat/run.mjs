import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { AndroidAdapter } from './android.mjs'
import { ecosystemCases } from './ecosystem.mjs'
import { NodeReferenceAdapter } from './node.mjs'
import { discoverOfficial, officialCases } from './official.mjs'
import { executeSuite, runtimeVersion } from './protocol.mjs'
import { compareReflection, mergeReflection, reflectionCases } from './reflect.mjs'
import { writeReport } from './report.mjs'
import { selectionPlan, selectTests } from './selection.mjs'
import { extractSources, syncSources } from './sources.mjs'
import { differentialCases } from './differential.mjs'

const root = resolve(import.meta.dirname, '../../build/node-compat')
const { values } = parseArgs({
  options: {
    device: { type: 'string' },
    out: { type: 'string' },
    cache: { type: 'string', default: join(root, 'upstream') },
    baseline: { type: 'string' },
    only: { type: 'string' },
    strict: { type: 'boolean' },
    'check-latest': { type: 'boolean' },
    'reference-only': { type: 'boolean' },
    offline: { type: 'boolean' },
  },
})
if (process.version !== runtimeVersion) throw Error('Expected ' + runtimeVersion + ', got ' + process.version)
if (!!values.device === !!values['reference-only']) throw Error('Specify --device SERIAL or --reference-only')
const baseline = values.baseline === undefined ? undefined : JSON.parse(await readFile(values.baseline, 'utf8'))
const { filters, destination } = selectionPlan(values, baseline)
const directory = resolve(values.out ?? join(root, destination))
const resources = await syncSources(values.cache, { offline: values.offline, checkLatest: values['check-latest'] })
const { sourceDir, docsPath, typesDir, ...upstream } = resources
const [sources, catalog, ecosystem, differential] = await Promise.all([
  extractSources(resources), discoverOfficial(sourceDir), ecosystemCases(), differentialCases(),
])
const official = await officialCases(sourceDir, catalog)
const tests = selectTests([...official, ...ecosystem, ...differential], filters)
if (!tests.length) throw Error('No tests selected')
const probes = reflectionCases()
const plan = [...probes, ...tests]
const metadata = {
  referenceVersion: runtimeVersion, upstream,
  official: {
    discovered: catalog.tests.length,
    selected: tests.filter(test => test.category === 'official').length,
    categories: Object.fromEntries(Object.entries(Object.groupBy(catalog.tests, t => t.category))
      .map(([key, files]) => [key, files.length])),
  },
  selection: filters ?? null,
}
console.log('Node.js', process.version, '官方文件', metadata.official.discovered, '纳入', metadata.official.selected,
  '结构探测', probes.length, '行为用例', tests.length)
if (resources.latest) console.log('同系列 LTS', resources.latest)

async function save(name, data) {
  const path = join(directory, name)
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(data, null, 2) + '\n')
}

async function run(adapter) {
  const records = await executeSuite(adapter, plan)
  const snapshot = mergeReflection(records)
  const results = records.slice(probes.length)
  const folder = adapter.name === 'node' ? 'reference' : adapter.name
  await Promise.all([
    save(folder + '/runtime.json', snapshot),
    save(folder + '/results.json', results),
  ])
  console.log(adapter.name, '公开路径', Object.keys(snapshot.apis).length, '脚本执行成功',
    results.filter(row => row.status === 'pass').length + '/' + tests.length)
  return { snapshot, results, metadata: adapter.metadata }
}

const [reference, target] = await Promise.all([
  run(new NodeReferenceAdapter()),
  values.device ? run(new AndroidAdapter(values.device)) : undefined,
  save('manifest/upstream.json', upstream),
  save('manifest/sources.json', sources),
  save('manifest/test-mapping.json', catalog),
  save('manifest/plan.json', tests.map(({ source, fixtures, ...test }) => ({
    ...test, fixtures: fixtures?.map(file => file.path),
  }))),
])

// 参考端真实出现的路径决定运行时分母。文档和类型中的额外声明单列，不推断它们在目标已实现。
const links = new Map()
for (const test of tests) {
  for (const id of test.apis ?? []) {
    if (!links.has(id)) links.set(id, [])
    links.get(id).push(test.id)
  }
}
const apis = Object.fromEntries(Object.entries(reference.snapshot.apis).map(([id, shape]) => [
  id, { ...sources.apis[id], shape, tests: links.get(id) ?? [] },
]))
await save('manifest/api.json', { referenceVersion: runtimeVersion, modules: reference.snapshot.modules, apis })

if (target) {
  const report = await writeReport(directory, {
    reference: reference.snapshot, target: target.snapshot, sourceApis: sources.apis,
    comparison: compareReflection(reference.snapshot, target.snapshot),
    tests, referenceResults: reference.results, targetResults: target.results, baseline,
    metadata: { ...metadata, ...target.metadata, targetVersion: target.metadata.runtimeVersion },
  })
  const { behavior } = report.summary
  console.log(JSON.stringify(report.summary))
  console.log('报告', join(directory, 'dashboard.html'))
  if (report.regressions.length || behavior.referenceFailed || behavior.errors || behavior.timeout ||
      behavior.crash || behavior.unknown || behavior.untested || reference.snapshot.errors.length ||
      target.snapshot.errors.length || (values.strict && (behavior.failed || behavior.partial))) process.exitCode = 1
} else if (reference.snapshot.errors.length || reference.results.some(r => !['pass', 'skip'].includes(r.status))) {
  process.exitCode = 1
}
