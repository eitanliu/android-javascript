import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { AndroidAdapter } from './android.mjs'
import { writeAudit } from './audit.mjs'
import { writeDeclarations } from './declarations.mjs'
import { directoryCases } from './directory-cases.mjs'
import { linkCases } from './link-cases.mjs'
import { localStorageCases } from './local-storage-cases.mjs'
import { watchCases } from './watch-cases.mjs'
import { isolatedTestCases } from './isolated-test-cases.mjs'
import { ecosystemCases } from './ecosystem.mjs'
import { engineBoundaryCases } from './engine-boundaries.mjs'
import { eventSourceCases } from './event-source-cases.mjs'
import { fileEvidenceCases } from './file-evidence.mjs'
import { writeGlobalMembers } from './global-members.mjs'
import { globalMemberCases } from './global-cases.mjs'
import { httpLifecycleCases } from './http-lifecycle.mjs'
import { httpErrorCases } from './http-error-cases.mjs'
import { httpReceiverCases } from './http-receivers.mjs'
import { attachHookReceiverEvidence, hookReceiverCases } from './hook-receivers.mjs'
import { httpUpgradeCases } from './http-upgrade-modes.mjs'
import { http2FileCases } from './http2-files.mjs'
import { inspectorModeCases } from './inspector-modes.mjs'
import { instanceCases } from './instance-cases.mjs'
import { networkPerformanceCases } from './performance-network.mjs'
import { miscReceiverCases } from './misc-receivers.mjs'
import { nestedConstantCases } from './nested-constants.mjs'
import { serializerReceiverCases } from './serializer-receivers.mjs'
import { streamReceiverCases } from './stream-receivers.mjs'
import { iterCases } from './iter-cases.mjs'
import { iterInstanceCases } from './iter-instances.mjs'
import { writeIterReport } from './iter-report.mjs'
import { platformBoundaryCases } from './platform-boundaries.mjs'
import { processModeCases } from './process-modes.mjs'
import { processOptionCases } from './process-option-cases.mjs'
import { promiseBoundaryCases } from './promise-boundaries.mjs'
import { tlsModeCases } from './tls-modes.mjs'
import { webSocketModeCases } from './websocket-modes.mjs'
import { webStorageCases } from './web-storage-cases.mjs'
import { workerAddressCases } from './worker-address-cases.mjs'
import { workerDirectoryCases } from './worker-directory-cases.mjs'
import { workerPerformanceCases } from './worker-performance.mjs'
import { vmModuleCases } from './vm-module-modes.mjs'
import { NodeReferenceAdapter } from './node.mjs'
import { mockModuleCases } from './mock-module-modes.mjs'
import { discoverOfficial, officialCases } from './official.mjs'
import { executeSuite, runtimeVersion } from './protocol.mjs'
import { compareReflection, mergeReflection, reflectionCases } from './reflect.mjs'
import { writeInterruptedRun, writeReport } from './report.mjs'
import { selectionPlan, selectTests } from './selection.mjs'
import { extractSources, syncSources } from './sources.mjs'
import { differentialCases } from './differential.mjs'
import { reviewCases } from './review-cases.mjs'
import { returnedObjectCases, writeReturnedObjects } from './return-objects.mjs'
import { streamEventCases } from './return-stream-events.mjs'
import { sourceCallCases } from './review-source-calls.mjs'
import { sourceObjectCases } from './source-objects.mjs'
import { secondaryMemberCases } from './secondary-members.mjs'
import { attachWorkerEvidence } from './review-workers.mjs'
import { surfaceCases } from './surface.mjs'
import { writeSurface } from './check-surface.mjs'

const root = resolve(import.meta.dirname, '../../build/node-compat')
const { values } = parseArgs({
  options: {
    device: { type: 'string' },
    out: { type: 'string' },
    cache: { type: 'string', default: join(root, 'upstream') },
    baseline: { type: 'string' },
    'gap-baseline': { type: 'string' },
    'audit-baseline': { type: 'string' },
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
const gapBaseline = values['gap-baseline'] === undefined ? baseline : JSON.parse(await readFile(values['gap-baseline'], 'utf8'))
if (gapBaseline !== baseline) selectionPlan(values, gapBaseline)
const auditBaseline = values['audit-baseline'] === undefined ? baseline : JSON.parse(await readFile(values['audit-baseline'], 'utf8'))
if (auditBaseline !== baseline) selectionPlan(values, auditBaseline)
const directory = resolve(values.out ?? join(root, destination))
const resources = await syncSources(values.cache, { offline: values.offline, checkLatest: values['check-latest'] })
const { sourceDir, docsPath, typesDir, ...upstream } = resources
const [sources, catalog, ecosystem, differential] = await Promise.all([
  extractSources(resources), discoverOfficial(sourceDir), ecosystemCases(), differentialCases(),
])
const official = await officialCases(sourceDir, catalog)
const selected = selectTests([
  ...official, ...ecosystem, ...attachHookReceiverEvidence(attachWorkerEvidence(differential)),
  ...hookReceiverCases(), ...fileEvidenceCases(), ...directoryCases(), ...isolatedTestCases(),
  ...linkCases(), ...watchCases(), ...processModeCases(), ...processOptionCases(),
  ...httpLifecycleCases(), ...httpErrorCases(), ...httpReceiverCases(), ...httpUpgradeCases(), ...http2FileCases(),
  ...webSocketModeCases(), ...tlsModeCases(), ...inspectorModeCases(),
  ...reviewCases(sourceDir), ...sourceCallCases(), ...sourceObjectCases(), ...secondaryMemberCases(),
  ...globalMemberCases(), ...instanceCases(), ...networkPerformanceCases(),
  ...miscReceiverCases(), ...nestedConstantCases(), ...serializerReceiverCases(), ...streamReceiverCases(),
  ...eventSourceCases(), ...webStorageCases(), ...localStorageCases(),
  ...workerAddressCases(), ...workerDirectoryCases(), ...workerPerformanceCases(),
  ...iterCases(), ...iterInstanceCases(), ...vmModuleCases(), ...mockModuleCases(),
  ...returnedObjectCases(), ...streamEventCases(),
  ...engineBoundaryCases(), ...promiseBoundaryCases(), ...platformBoundaryCases(),
], filters)
if (!selected.length) throw Error('No tests selected')
const tests = selected.filter(test => test.category !== 'boundary' && !test.returnedObjects)
const returned = selected.filter(test => test.returnedObjects)
const boundaries = selected.filter(test => test.category === 'boundary')
const probes = reflectionCases()
const structure = await surfaceCases()
const plan = [...probes, ...structure, ...returned, ...tests, ...boundaries]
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
  '结构探测', probes.length, '结构操作组', structure.length, '返回对象组', returned.length,
  '行为用例', tests.length, '边界观察', boundaries.length)
if (resources.latest) console.log('同系列 LTS', resources.latest)

async function save(name, data) {
  const path = join(directory, name)
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, JSON.stringify(data, null, 2) + '\n')
}

async function run(adapter) {
  let records
  try {
    records = await executeSuite(adapter, plan)
  } catch (error) {
    if (adapter.name === 'android') {
      const file = await writeInterruptedRun(directory, plan, error)
      console.error('Android 中断记录', file)
    }
    throw error
  }
  const snapshot = mergeReflection(records)
  const structureResults = records.slice(probes.length, probes.length + structure.length)
  const objectOffset = probes.length + structure.length
  const offset = objectOffset + returned.length
  const objects = records.slice(objectOffset, offset)
  const results = records.slice(offset, offset + tests.length)
  const boundaryResults = records.slice(offset + tests.length)
  const folder = adapter.name === 'node' ? 'reference' : adapter.name
  await Promise.all([
    save(folder + '/runtime.json', snapshot),
    save(folder + '/structure.json', structureResults),
    save(folder + '/returned-objects.json', objects),
    save(folder + '/results.json', results),
    save(folder + '/boundaries.json', boundaryResults),
  ])
  const completed = items => items.filter(row => row.status === 'pass').length + '/' + items.length
  console.log(adapter.name, '公开路径', Object.keys(snapshot.apis).length, '行为脚本执行成功', completed(results),
    '边界脚本执行成功', completed(boundaryResults))
  return { snapshot, results, structureResults, objects, boundaryResults, metadata: adapter.metadata }
}

const [reference, target] = await Promise.all([
  run(new NodeReferenceAdapter()),
  values.device ? run(new AndroidAdapter(values.device)) : undefined,
  save('manifest/upstream.json', upstream),
  save('manifest/sources.json', sources),
  save('manifest/returned-objects.json', returned.map(({ source, fixtures, ...test }) => test)),
  save('manifest/boundary-plan.json', boundaries.map(({ source, ...entry }) => entry)),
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
async function writeSupplements(metadata, results = []) {
  await writeGlobalMembers(directory, reference.snapshot, target?.snapshot, metadata, results)
  const objects = await writeReturnedObjects(directory, {
    tests: returned, referenceResults: reference.objects, targetResults: target?.objects, metadata,
  })
  // 探针执行失败与真实描述符不同分开记录。缺少任一端的有效观察值时，整批结果不能视作完整。
  if (objects.probes.some(item => item.reference.status !== 'pass' || target && item.target.status !== 'pass')) {
    process.exitCode = 1
  }
}

if (target) {
  const details = { ...metadata, ...target.metadata, targetVersion: target.metadata.runtimeVersion }
  const surface = await writeSurface(directory, {
    tests: structure, referenceResults: reference.structureResults, targetResults: target.structureResults, metadata: details,
  })
  const report = await writeReport(directory, {
    reference: reference.snapshot, target: target.snapshot, sourceApis: sources.apis,
    comparison: compareReflection(reference.snapshot, target.snapshot),
    tests, referenceResults: reference.results, targetResults: target.results, baseline, gapBaseline,
    boundaries, referenceBoundaries: reference.boundaryResults, targetBoundaries: target.boundaryResults,
    structureSummary: surface.summary, structureEvidence: surface.evidence, metadata: details,
  })
  await writeSupplements(report.metadata, report.tests)
  await writeIterReport(directory, report)
  await writeDeclarations(directory, report, sources)
  await writeAudit(directory, {
    report, baseline, gapBaseline, auditBaseline, boundaries: report.boundaries,
  })
  const { behavior } = report.summary
  console.log(JSON.stringify(report.summary))
  console.log('报告', join(directory, 'dashboard.html'))
  const boundaryFailure = report.boundaries.some(test => !['PASS', 'PLATFORM_LIMITED'].includes(test.status))
  if (boundaryFailure || surface.summary.errors || report.regressions.length || behavior.referenceFailed || behavior.errors || behavior.timeout ||
      behavior.crash || behavior.unknown || behavior.untested || reference.snapshot.errors.length ||
      target.snapshot.errors.length || (values.strict && (behavior.failed || behavior.partial))) process.exitCode = 1
} else {
  await writeSupplements(metadata)
  if (reference.snapshot.errors.length || reference.structureResults.some(r => r.status !== 'pass') ||
      reference.results.some(r => !['pass', 'skip'].includes(r.status)) || reference.boundaryResults.some(r => r.status !== 'pass')) {
    process.exitCode = 1
  }
}
