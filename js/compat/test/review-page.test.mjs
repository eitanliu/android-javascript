import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { renderReviewPage } from '../review-page.mjs'
import { reviewPaths } from '../path-review.mjs'

// 只模拟页面使用的文本节点和控件，不启动浏览器，不提供网络或 HTML 写入能力。
function mount(review) {
  class Element {
    children = []
    value = ''
    text = ''
    attributes = new Map()
    set innerHTML(value) { assert.fail('Unexpected HTML assignment ' + value) }
    set textContent(value) { this.text = String(value) }
    get textContent() { return this.text + this.children.map(child => child.textContent).join(' ') }
    append(...items) { this.children.push(...items) }
    replaceChildren(...items) { this.children = items }
    setAttribute(name, value) { this.attributes.set(name, value) }
  }
  const html = renderReviewPage(review)
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, key]) => [key, new Element()]))
  const get = key => elements.get(key)
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 2)
  get('review').textContent = scripts[0][1]
  assert.deepEqual(JSON.parse(scripts[0][1]), review)
  runInNewContext(scripts[1][1], {
    document: { getElementById: get, createElement: () => new Element() },
  })
  function select(name, value) {
    const control = get(name)
    control.value = value
    if (name === 'query') control.oninput()
    else control.onchange()
  }
  function expand() {
    const row = get('rows').children[0]
    row.open = true
    row.ontoggle()
    return row.textContent
  }
  return { html, get, select, expand }
}

function fixture() {
  const id = 'node:sample.read'
  const test = { mode: 'default', reference: 'PASS', target: 'PASS', status: 'PASS', verified: true }
  const cases = [
    [id, 'direct', 'PASS'],
    ['node:sample.create', 'errorOnly', 'PASS'],
    ['node:other.message', 'none', 'MISSING'],
    ['node:other.identity', 'value', 'PASS'],
    ['node:other.borrowed', 'borrowedOnly', 'PARTIAL'],
    ['node:other.pending', 'none', 'PLATFORM_LIMITED'],
  ]
  const report = { apis: {} }
  const audit = {
    inventory: {}, rows: [], scoped: [], baseline: null,
    modes: { default: '普通会话', memory: '内存卷' },
    metadata: { referenceVersion: 'v24.24.0', targetVersion: '159', tests: 5 },
  }
  for (const [name, classification, status] of cases) {
    report.apis[name] = {
      module: name.split('.')[0], status,
      reference: { kind: 'function', prototypeDepth: 1 }, target: { kind: 'function' },
    }
    audit.inventory[name] = { classification, status }
  }
  const constant = report.apis['node:other.pending']
  constant.reference.constant = 0
  constant.target.constant = 3
  constant.differences = ['constant']
  const now = new Map([
    [id, [
      { ...test, id: 'local/input', type: 'error' },
      { ...test, id: 'volume/read', type: 'call', branch: 'read-local', mode: 'memory',
        flags: ['--test-flag'], measurement: { node: '本地文件', android: '虚拟卷' } },
    ]],
    ['node:sample.create', [{ ...test, id: 'invalid', type: 'error' }]],
    ['node:other.identity', [{ ...test, id: 'identity', type: 'value' }]],
    ['node:other.borrowed', [{ ...test, id: 'receiver', type: 'borrowed' }]],
  ])
  const observations = new Map([['node:other.message', [{
    ...test, id: 'boundary/message', status: 'PLATFORM_LIMITED', reason: '只观察到状态',
    verified: false, observed: true, type: 'boundary',
  }]]])
  return reviewPaths({ report, audit, now, observations, regression: new Map() })
}

// 启动参数、运行模式与事件类型必须在同一个样本中成立，不能合并不同分支的结果。
test('reviewFiltersMatchOneSample', () => {
  const { select, get, expand } = mount(fixture())
  select('module', 'node:sample')
  select('flag', '--test-flag')
  select('mode', 'default')
  assert.equal(get('empty').hidden, false)
  select('mode', 'memory')
  select('type', 'error')
  assert.equal(get('rows').children.length, 0)
  select('type', 'call')
  select('query', 'READ-LOCAL')
  const visible = expand()
  for (const text of ['volume/read', 'read-local', '--test-flag', '内存卷', '双端已核对', '本地文件', '虚拟卷']) {
    assert.ok(visible.includes(text), text)
  }
  assert.doesNotMatch(visible, /local\/input/)
  get('reset').onclick()
  assert.equal(get('rows').children.length, 6)
  assert.equal(get('query').value, '')
})

// 待核实、仅取值、拒绝、借用和边界观察不会被统计为正向调用，0 值仍可见。
test('reviewDistinguishesObservationsAndValues', () => {
  const { get, select, expand } = mount(fixture())
  for (const card of get('cards').children) {
    card.onclick()
    assert.equal(get('rows').children.length, 1)
    assert.equal(card.attributes.get('aria-pressed'), 'true')
    card.onclick()
  }
  select('structure', 'MISSING')
  select('status', 'PLATFORM_LIMITED')
  const boundary = expand()
  assert.match(boundary, /仅边界观察/)
  assert.match(boundary, /只观察到状态/)
  assert.doesNotMatch(boundary, /双端已核对/)
  get('reset').onclick()
  select('structure', 'PLATFORM_LIMITED')
  assert.match(expand(), /Node.js 0 · Android 3/)
})

// 不可信的用例名、路径、备注和条件作为纯文本保留，不能结束 JSON 区块或生成可执行代码。
test('reviewEscapesUntrustedValues', () => {
  const review = fixture()
  const input = '</script><img src="x" onerror="throw 1"><script>\u2028&\u2029'
  review.rows[0].id = input
  review.rows[0].notes.push(input)
  review.rows[0].tests[0].id = input
  review.modes.default = input
  const { html, expand } = mount(review)
  assert.doesNotMatch(html, /<img|\bfetch\s*\(|<script src=|\.innerHTML\s*=/i)
  assert.ok(expand().includes(input))
})

// 分页不一次创建全部样本，筛选后回到首页，空报告仍可重置。
test('reviewPaginationAndEmptyInput', () => {
  const data = fixture()
  data.rows = Array.from({ length: 93 }, (_, index) => ({ ...data.rows[0], id: 'path.' + index }))
  const { get, select } = mount(data)
  assert.equal(get('rows').children.length, 40)
  get('next').onclick()
  get('next').onclick()
  assert.equal(get('rows').children.length, 13)
  assert.equal(get('next').disabled, true)
  select('query', 'path.92')
  assert.equal(get('rows').children.length, 1)
  assert.equal(get('prev').disabled, true)
  const empty = mount({ ...data, rows: [], summary: { total: 0 } })
  empty.get('reset').onclick()
  assert.equal(empty.get('empty').hidden, false)
  assert.equal(empty.get('next').disabled, true)
})

// 筛选样本不会掩盖整条路径已经观察到的限制。子集提示按选中的实际用例数展示。
test('reviewKeepsScopeAndLimitationsVisibleAcrossFilters', () => {
  const data = fixture()
  assert.equal(mount(data).get('selection').textContent, '')
  data.metadata.selection = ['node:tls']
  const subject = data.rows.find(row => row.id === 'node:sample.read')
  subject.notes.push('握手前与实际握手后 ENOTSUP 属于不同状态。')
  subject.boundaries.push({
    id: 'integration/observed', type: 'boundary', scenario: true, observed: true, verified: false,
    mode: 'tls-loopback', status: 'PLATFORM_LIMITED', reference: 'PASS', target: 'PASS',
  })
  const page = mount(data)
  assert.equal(page.get('selection').hidden, false)
  assert.match(page.get('selection').textContent, /所选的 5 个用例.*子集/)
  page.select('mode', 'default')
  page.select('query', 'node:sample.read')
  assert.match(page.get('rows').textContent, /正向操作.*平台差异.*1 \/ 3 条/)
  const text = page.expand()
  assert.match(text, /ENOTSUP/)
  assert.doesNotMatch(text, /integration\/observed/)
  page.select('mode', 'tls-loopback')
  assert.match(page.expand(), /关联场景/)
  page.select('mode', 'unknown')
  assert.equal(page.get('empty').hidden, false)
  assert.equal(page.get('selection').hidden, false)
  page.get('reset').onclick()
  assert.equal(page.get('selection').hidden, false)
})
