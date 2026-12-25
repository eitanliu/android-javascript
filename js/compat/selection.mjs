// 原生和双端各自隔离全量、子集的默认输出。回归比较仅对两份完整的双端报告有意义。
export function selectionPlan({ 'reference-only': referenceOnly, only }, baseline) {
  const filters = only?.split(',').map(value => value.trim()).filter(Boolean)
  if (filters && !filters.length) throw Error('No tests selected by --only')
  if (baseline !== undefined) {
    if (referenceOnly) throw Error('--baseline requires --device')
    if (filters || baseline?.metadata?.selection?.length) {
      throw Error('Compare a full baseline against the full test plan')
    }
    const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    if (baseline?.schemaVersion !== 1 || !mapping(baseline.modules) ||
        !mapping(baseline.apis) || !Array.isArray(baseline.tests)) {
      throw Error('Expected a compatibility.json baseline')
    }
  }
  const destination = referenceOnly
    ? filters ? 'reference-selected' : 'reference-run'
    : filters ? 'selected' : 'reports'
  return { filters, destination }
}

// 多个筛选词可以命中同一条用例。逐个核实命中，即使前面的条件已选中该用例。
export function selectTests(tests, filters) {
  if (!filters) return tests
  const unmatched = new Set(filters)
  const selected = tests.filter(test => {
    let matched = false
    for (const filter of filters) {
      if (test.category === filter || test.id === filter || test.modules?.includes(filter) || test.filename === filter) {
        unmatched.delete(filter)
        matched = true
      }
    }
    return matched
  })
  if (unmatched.size) throw Error('Unknown --only selection: ' + [...unmatched].join(', '))
  return selected
}
