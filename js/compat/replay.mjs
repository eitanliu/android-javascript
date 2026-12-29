import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { writeAudit } from './audit.mjs'
import { writeSurface } from './check-surface.mjs'
import { writeDeclarations } from './declarations.mjs'
import { writeGlobalMembers } from './global-members.mjs'
import { writeIterReport } from './iter-report.mjs'
import { statuses } from './protocol.mjs'
import { compareReflection } from './reflect.mjs'
import { writeReport } from './report.mjs'
import { writeReturnedObjects } from './return-objects.mjs'
import { selectionPlan, selectTests } from './selection.mjs'
import { surfaceCases } from './surface.mjs'

const artifacts = [
  'api-audit.json', 'api-audit.md', 'api-review.json', 'api-review.md', 'api-review.csv', 'api-review.html',
  'error-branches.json', 'error-branches.md', 'global-members.json', 'global-members.md',
  'returned-objects.json', 'returned-objects.md', 'iter-report.json', 'iter-report.md',
  'declarations.json', 'declarations.md', 'declarations.csv',
]
const digest = data => createHash('sha256').update(data).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function check(condition, message) {
  if (!condition) throw Error(message)
}

function match(actual, expected, field) {
  check(isDeepStrictEqual(actual, expected), '归档内容不一致 ' + field)
}

function entries(rows, label) {
  check(Array.isArray(rows), '缺少清单 ' + label)
  const values = new Map()
  for (const row of rows) {
    check(typeof row?.id === 'string' && row.id && !values.has(row.id), '缺失或重复的 ID ' + label + ' ' + row?.id)
    values.set(row.id, row)
  }
  return values
}

// 使用归档自身的计划。不得按当前工作树增补历史用例，也不把子集和全量历史基准进行比较。
export function checkSelection(report, tests, baselines) {
  const selection = report.metadata?.selection
  check(selection === null || (Array.isArray(selection) && selection.length &&
    selection.every(item => typeof item === 'string' && item.trim())), '无效的归档筛选条件')
  check(entries(tests, 'plan').size > 0, '测试计划为空')
  match(selectTests(tests, selection), tests, '筛选子集')
  for (const baseline of new Set(baselines.filter(value => value !== undefined))) {
    selectionPlan({ only: selection?.join(',') }, baseline)
    check(baseline.metadata?.referenceVersion && baseline.metadata.targetVersion &&
      Number.isFinite(Date.parse(baseline.metadata.generatedAt)), '基线元数据不完整')
    entries(baseline.tests, 'baseline')
  }
}

export function checkHistory(report, baseline, gapBaseline, auditBaseline, published) {
  match(baseline?.metadata ?? null, report.baseline, '历史回归基准')
  match(version(gapBaseline), report.gapBaseline, '历史缺口基准')
  // 旧主报告不保存第三份基准，仅将同轮发布的审核摘要用于交叉校验，绝不读取它的证据条目来生成新结果。
  if (published?.metadata?.generatedAt === report.metadata.generatedAt && Object.hasOwn(published, 'auditBaseline')) {
    match(version(auditBaseline), published.auditBaseline, '历史审核基准')
  }
}

function version(input) {
  if (!input) return null
  const { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection } = input.metadata
  return { generatedAt, referenceVersion, targetVersion, platform, arch, sdk, selection, tests: input.tests.length }
}

export function checkRaw(plan, results, metadata, label) {
  const expected = entries(plan, label)
  const observed = entries(results, label)
  check(expected.size === observed.size, '原始记录数量不一致 ' + label)
  return [...expected.keys()].map(id => {
    const row = observed.get(id)
    check(row && statuses.has(row.status), '缺少有效原始记录 ' + label + ' ' + id)
    for (const [key, value] of Object.entries(metadata)) match(row[key], value, label + ' ' + id + ' ' + key)
    return row
  })
}

// 一个探针返回多条路径。只核对探针 ID 会漏掉清单删行、重行或两端返回不同路径的情况。
export function checkReturned(plan, reference, android) {
  const seen = new Set()
  const sides = [entries(reference, 'reference/returned-objects'), entries(android, 'android/returned-objects')]
  for (const test of plan) {
    const paths = entries(test.returnedObjects, test.id)
    check(paths.size && Array.isArray(test.apis), '返回对象清单为空 ' + test.id)
    const expected = [...paths.keys()].sort()
    match([...test.apis].sort(), expected, test.id + ' 返回对象路径')
    for (const id of expected) {
      check(!seen.has(id), '返回对象跨组重复 ' + id)
      seen.add(id)
    }
    for (const side of sides) {
      const row = side.get(test.id)
      if (row?.status !== 'pass') continue
      const observations = JSON.parse(row.value)
      check(record(observations), '无效返回对象记录 ' + test.id)
      match(Object.keys(observations).sort(), expected, test.id + ' 返回对象实测路径')
    }
  }
}

async function readSide(directory, folder, plan, metadata) {
  const read = file => json(join(directory, folder, file + '.json'))
  const snapshot = await read('runtime')
  check(record(snapshot.apis) && record(snapshot.modules) && record(snapshot.globalMembers?.records) &&
    Object.keys(snapshot.globalMembers.records).length && record(snapshot.globalMembers.roots) &&
    Array.isArray(snapshot.globalMembers.unavailable), '缺少原始反射记录 ' + folder)
  const identity = folder === 'reference'
    ? { runtimeVersion: snapshot.version, platform: snapshot.platform, arch: snapshot.arch }
    : { runtimeVersion: metadata.targetVersion, platform: metadata.platform, arch: metadata.arch, sdk: metadata.sdk }
  match(snapshot.platform, identity.platform, folder + ' platform')
  if (folder === 'reference') match(snapshot.version, metadata.referenceVersion, 'Node.js 版本')
  const result = { snapshot }
  for (const [key, cases] of Object.entries(plan)) {
    result[key] = checkRaw(cases, await read(key), identity, folder + '/' + key)
  }
  return result
}

function checkManifest(manifest, sources, reference, metadata, tests, catalog) {
  match(metadata.upstream.version, metadata.referenceVersion, '上游版本')
  match(manifest.referenceVersion, metadata.referenceVersion, 'API 清单版本')
  match(manifest.modules, reference.modules, '模块清单')
  const indexed = entries(catalog.tests, 'test-mapping')
  const official = tests.filter(row => row.category === 'official')
  match(official.length, metadata.official.selected, '官方用例数')
  match(indexed.size, metadata.official.discovered, '上游用例数')
  const categories = Object.groupBy(catalog.tests, test => test.category)
  match(Object.fromEntries(Object.entries(categories).map(([key, rows]) => [key, rows.length])),
    metadata.official.categories, '上游用例分类')
  for (const test of official) {
    const entry = indexed.get(test.id)
    check(entry && test.sha256, '缺少上游用例 ' + test.id)
    match(test.sha256, entry.sha256, test.id + ' sha256')
    match(test.filename, entry.filename, test.id + ' filename')
  }
  const links = new Map()
  for (const test of tests) {
    for (const id of test.apis ?? []) {
      if (!links.has(id)) links.set(id, [])
      links.get(id).push(test.id)
    }
  }
  match(Object.keys(manifest.apis).sort(), Object.keys(reference.apis).sort(), '反射路径')
  for (const [id, shape] of Object.entries(reference.apis)) {
    match(manifest.apis[id], { ...sources.apis[id], shape, tests: links.get(id) ?? [] }, id)
  }
}

// 先复算主报告。只有从原始记录得到同一结论，才允许生成附表。临时主报告不作为新的设备记录发布。
async function rebuild(plan, node, android, sources, metadata, baseline, gapBaseline, evidence) {
  const work = await mkdtemp(join(tmpdir(), 'compat-replay-'))
  try {
    const { generatedAt, ...details } = metadata
    const structure = await writeSurface(work, {
      tests: plan.structure, referenceResults: node.structure, targetResults: android.structure, metadata: details,
    })
    const { evidence: verified, ...observations } = structure
    match(observations, evidence, 'structure-evidence.json')
    const report = await writeReport(work, {
      reference: node.snapshot, target: android.snapshot, sourceApis: sources.apis,
      comparison: compareReflection(node.snapshot, android.snapshot), metadata, baseline, gapBaseline,
      tests: plan.results, referenceResults: node.results, targetResults: android.results,
      structureSummary: structure.summary, structureEvidence: verified,
      boundaries: plan.boundaries, referenceBoundaries: node.boundaries, targetBoundaries: android.boundaries,
    })
    return JSON.parse(JSON.stringify(report))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function canonicalOutput(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return join(await canonicalOutput(dirname(path)), basename(path))
  }
}

export async function checkDestination(source, output) {
  const directory = await realpath(source)
  const target = await canonicalOutput(resolve(output))
  const path = relative(directory, target)
  check(path === '..' || path.startsWith('..' + sep), '复算目录必须独立于原报告目录')
  const existing = await readdir(target).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  check(!existing?.length, '复算目录必须为空')
  return target
}

export async function compareFiles(source, output, names = artifacts) {
  const files = []
  for (const file of names) {
    const previous = await readFile(join(source, file)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    const actual = digest(await readFile(join(output, file)))
    const expected = previous === undefined ? null : digest(previous)
    const status = expected === null ? 'MISSING' : expected === actual ? 'MATCH' : 'DIFFERENT'
    files.push({ file, status, expected, actual })
  }
  return files
}

export async function replay({ report: input, baseline: prior, gapBaseline: gap, auditBaseline: audit, out }) {
  check(input && out, '请提供 --report 归档目录或 compatibility.json，以及 --out 新目录')
  const path = await realpath(input)
  const directory = (await stat(path)).isDirectory() ? path : dirname(path)
  check(path === directory || basename(path) === 'compatibility.json', '无效的报告路径')
  const output = await checkDestination(directory, out)
  const read = file => json(join(directory, file + '.json'))
  const archived = await read('compatibility')
  const { metadata } = archived
  check(archived.schemaVersion === 1 && metadata?.referenceVersion && metadata.targetVersion &&
    metadata.platform === 'android' && metadata.arch && metadata.sdk && Number.isFinite(Date.parse(metadata.generatedAt)),
    '需要完整的双端 compatibility.json')
  match(metadata.runtimeVersion, metadata.targetVersion, 'Android 版本')
  match(await read('manifest/upstream'), metadata.upstream, '上游元数据')
  const plan = {
    results: await read('manifest/plan'), boundaries: await read('manifest/boundary-plan'),
    'returned-objects': await read('manifest/returned-objects'), structure: await surfaceCases(),
  }
  const baseline = prior ? await json(prior) : undefined
  const gapBaseline = gap ? await json(gap) : baseline
  const auditBaseline = audit ? await json(audit) : baseline
  checkSelection(archived, [...plan.results, ...plan.boundaries, ...plan['returned-objects']],
    [baseline, gapBaseline, auditBaseline])
  check(metadata.selection || plan['returned-objects'].length, '完整报告缺少返回对象探针')
  const published = await read('api-audit').catch(error => {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  })
  checkHistory(archived, baseline, gapBaseline, auditBaseline, published)
  const node = await readSide(directory, 'reference', plan, metadata)
  const android = await readSide(directory, 'android', plan, metadata)
  checkReturned(plan['returned-objects'], node['returned-objects'], android['returned-objects'])
  const sources = await read('manifest/sources')
  checkManifest(await read('manifest/api'), sources, node.snapshot, metadata, plan.results, await read('manifest/test-mapping'))
  const report = await rebuild(plan, node, android, sources, metadata, baseline, gapBaseline, await read('structure-evidence'))
  for (const key of new Set([...Object.keys(archived), ...Object.keys(report)])) {
    match(report[key], archived[key], 'compatibility.json / ' + key)
  }
  await mkdir(output, { recursive: true })
  await writeGlobalMembers(output, node.snapshot, android.snapshot, metadata, report.tests)
  const objects = await writeReturnedObjects(output, {
    tests: plan['returned-objects'], referenceResults: node['returned-objects'],
    targetResults: android['returned-objects'], metadata,
  })
  await writeIterReport(output, report)
  await writeDeclarations(output, report, sources)
  await writeAudit(output, { report, baseline, gapBaseline, auditBaseline, boundaries: report.boundaries })
  const files = await compareFiles(directory, output)
  const complete = !objects.summary.REFERENCE_UNAVAILABLE && !objects.summary.TARGET_UNAVAILABLE &&
    !report.structureSummary.errors && !report.probeErrors.reference.length && !report.probeErrors.target.length &&
    objects.probes.every(item => item.reference.status === 'pass' && item.target.status === 'pass')
  const result = {
    schemaVersion: 1, metadata, complete, consistent: complete && files.every(row => row.status === 'MATCH'),
    baselines: { baseline: version(baseline), gapBaseline: version(gapBaseline), auditBaseline: version(auditBaseline) },
    files,
  }
  await writeFile(join(output, 'replay.json'), JSON.stringify(result, null, 2) + '\n')
  return result
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    report: { type: 'string' }, out: { type: 'string' }, baseline: { type: 'string' },
    'gap-baseline': { type: 'string' }, 'audit-baseline': { type: 'string' },
  } })
  const result = await replay({ ...values, gapBaseline: values['gap-baseline'], auditBaseline: values['audit-baseline'] })
  for (const { file, status } of result.files) console.log(status, file)
  if (!result.complete) console.error('原始探针未完整成功，不能确认复算一致')
  if (!result.consistent) process.exitCode = 1
}
