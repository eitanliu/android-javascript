import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const boolean = value => typeof value === 'boolean'

function byId(results) {
  const entries = new Map()
  for (const row of results) {
    if (entries.has(row.id)) throw Error('重复的结构用例结果 ' + row.id)
    entries.set(row.id, row)
  }
  return entries
}

function decode(row) {
  if (!row) return { error: 'MISSING_RESULT' }
  if (row.status !== 'pass' || row.exitCode !== 0 || row.returnType !== 'object') {
    return { error: row.error?.code ?? row.error?.name ?? (row.status === 'pass' ? 'INVALID_RESULT' : row.status) }
  }
  try {
    const data = JSON.parse(row.value)
    if (record(data)) return { data }
  } catch {
    // 单组的传输错误不能使两个无效结果相等。
  }
  return { error: 'INVALID_PAYLOAD' }
}

function valid(check, sample) {
  if (check === 'constant' || check === 'entry') {
    const type = check === 'constant' ? Number.isFinite(sample.constant) : typeof sample.entry === 'string'
    return type && valid('descriptor', sample)
  }
  const value = sample[check]
  if (check === 'signature') {
    return value === null || (Array.isArray(value) && value.length >= 2 && value.at(-1) === 0 &&
      value.every((length, index) => length === Math.max(0, value.length - index - 2)))
  }
  if (check === 'namespace') return boolean(value)
  if (!record(value)) return false
  if (check === 'prototype') {
    return Number.isInteger(value.hops) && value.hops > 0 && value.identity === true &&
      value.shadowed === true && value.restored === true && (boolean(value.written) || value.written === null)
  }
  if (check === 'descriptor') {
    return boolean(value.data) && boolean(value.enumerable) && boolean(value.redefined) && boolean(value.deleted) &&
      (value.data ? boolean(value.writable) : value.writable === null)
  }
  return false
}

function sample(group, id, checks) {
  if (group.error) return { error: group.error }
  const item = group.data[id]
  if (record(item) && (item.missing || item.error || item.unavailable || checks.every(check => valid(check, item)))) return item
  return { error: 'INVALID_SAMPLE' }
}

function compare(id, reference, target, differences, platform) {
  if (reference.error || target.error) return 'ERROR'
  if (reference.unavailable || target.unavailable || reference.missing) return 'UNTESTED'
  if (target.missing) return 'MISSING'
  if (!differences.length) return 'PASS'
  if (platform === 'android' && id.endsWith('.OPENSSL_VERSION_NUMBER') &&
      differences.length === 1 && differences[0] === 'constant') return 'PLATFORM_LIMITED'
  return 'PARTIAL'
}

// 传输按模块批处理，证据逐路径判定。用例进程成功不代表组内所有操作都一致。
export async function writeSurface(directory, { tests, referenceResults, targetResults, metadata = {} }) {
  const refs = byId(referenceResults)
  const targets = byId(targetResults)
  const rows = []
  const evidence = []
  const seen = new Set()
  const summary = { total: 0, matched: 0, different: 0, platformLimited: 0, untested: 0, errors: 0 }
  const counts = {
    PASS: 'matched', PARTIAL: 'different', MISSING: 'different', PLATFORM_LIMITED: 'platformLimited',
    UNTESTED: 'untested', ERROR: 'errors',
  }
  for (const test of tests) {
    const expected = decode(refs.get(test.id))
    const actual = decode(targets.get(test.id))
    for (const id of test.apis) {
      if (seen.has(id)) throw Error('重复的结构证据路径 ' + id)
      seen.add(id)
      const checks = test.surfaceChecks[id]
      const reference = sample(expected, id, checks)
      const target = sample(actual, id, checks)
      const keys = new Set([...Object.keys(reference), ...Object.keys(target)])
      const differences = [...keys].filter(key => !isDeepStrictEqual(reference[key], target[key]))
      const status = compare(id, reference, target, differences, metadata.platform)
      summary.total++
      summary[counts[status]]++
      rows.push({ id, test: test.id, checks, status, differences, reference, target })
      evidence.push({
        id: 'structure/' + id, category: 'structure', status, apis: [id], verifiedApis: [id],
        verificationTypes: { [id]: test.verificationTypes[id] },
        reference: { status: reference.error ? 'error' : 'pass' },
        target: { status: target.error ? 'error' : 'pass' },
      })
    }
  }
  const { source } = JSON.parse(await readFile(new URL('./surface.json', import.meta.url), 'utf8'))
  const report = { schemaVersion: 1, metadata, source, summary, rows }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'structure-evidence.json'), JSON.stringify(report, null, 2) + '\n')
  return { ...report, evidence }
}
