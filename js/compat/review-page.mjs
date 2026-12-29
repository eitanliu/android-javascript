// 报告可从本地文件直接打开。外部文本只进入 JSON 数据块，渲染时一律作为文本节点写入。
export function renderReviewPage(review) {
  const data = JSON.stringify(review).replace(/[<>&\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Node.js 公开路径逐项复核</title>
<style>
:root {
  --page:#f2f5f7; --panel:#fff; --text:#142838; --muted:#526575; --line:#dbe4e9;
  --accent:#08665c; --soft:#e1f3ed; --warn:#8d4606; --warn-bg:#fff0dd; --fail:#b22b42; --fail-bg:#fce5e9;
}
@media (prefers-color-scheme:dark) {
  :root {
    --page:#101a21; --panel:#18262f; --text:#e8f0f4; --muted:#adc0ca; --line:#30434e;
    --accent:#74dfce; --soft:#193d3c; --warn:#ffbf79; --warn-bg:#492e1f; --fail:#ff9ba8; --fail-bg:#492831;
  }
}
* { box-sizing:border-box }
body { margin:0; background:var(--page); color:var(--text); font:15px/1.6 system-ui,sans-serif; font-variant-numeric:tabular-nums }
main { margin:auto; padding:36px 24px; max-width:1320px }
header,nav,footer,.line,.tags { display:flex; flex-wrap:wrap; align-items:center; gap:12px }
header,footer,.line { justify-content:space-between }
h1 { margin:0; font-size:clamp(24px,3.2vw,36px); letter-spacing:-.03em }
h2 { font-size:15px; margin:12px 0 4px }
p { margin:4px 0; color:var(--muted) }
a,summary,button { color:var(--accent); cursor:pointer }
a { text-underline-offset:4px }
button,input,select { font:inherit; color:var(--text); border:1px solid var(--line); border-radius:8px; background:var(--panel); padding:7px 12px }
button:hover:not(:disabled),button[aria-pressed=true] { color:var(--accent); background:var(--soft); border-color:var(--accent) }
button:disabled { opacity:.5; cursor:default }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
#cards { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:12px; margin:24px 0 12px }
#cards button { border-radius:14px; text-align:left; padding:14px 16px; color:var(--muted); font-size:14px }
#cards strong { display:block; font-size:28px; font-weight:650; letter-spacing:-.02em; color:var(--text) }
#cards [aria-pressed=true] strong { color:var(--accent) }
section { border:1px solid var(--line); border-radius:16px; background:var(--panel); margin:18px 0; overflow:hidden }
#filters { display:grid; gap:10px; padding:16px 20px; grid-template-columns:repeat(4,minmax(0,1fr)) }
label,small,.hint,.head { color:var(--muted); font-size:13px }
label:first-child { grid-column:span 2 }
input,select { display:block; width:100%; margin-top:4px; font-size:14px }
footer,.line { padding:10px 20px; color:var(--muted); font-size:14px }
.line { border-top:1px solid var(--line) }
.grid { display:grid; align-items:start; grid-template-columns:minmax(0,2.6fr) 1fr 1.25fr 1.55fr; gap:14px; padding:12px 20px }
.head { background:var(--page); font-weight:600 }
summary { list-style:none; color:var(--text) }
summary::-webkit-details-marker { display:none }
summary:focus-visible { outline-offset:-3px }
summary:hover,details[open] summary { background:var(--page) }
summary b { position:relative; padding-left:18px; font:600 14px/1.6 ui-monospace,monospace }
summary b::before { content:'▸'; color:var(--accent); position:absolute; left:0 }
details[open] summary b::before { content:'▾' }
details { border-bottom:1px solid var(--line); overflow-wrap:anywhere }
small { display:block; margin-top:3px; font-family:system-ui,sans-serif; font-weight:400 }
.tag { display:inline-block; border-radius:6px; padding:3px 8px; background:var(--page); font-size:13px; font-weight:600 }
.good { color:var(--accent); background:var(--soft) }
.warn { color:var(--warn); background:var(--warn-bg) }
.bad { color:var(--fail); background:var(--fail-bg) }
.body { padding:12px 22px 16px 38px; font-size:14px }
.tags { gap:6px }
.record { padding:12px 0; border-top:1px solid var(--line) }
code { display:block; font:14px/1.6 ui-monospace,monospace; margin-bottom:5px }
#empty { padding:30px 20px; text-align:center }
#stamp { font-size:13px }
@media (max-width:900px) {
  #cards { grid-template-columns:repeat(3,minmax(0,1fr)) }
  #filters { grid-template-columns:repeat(2,minmax(0,1fr)) }
  .grid { grid-template-columns:minmax(0,2fr) 1fr 1fr }
  .grid>:last-child { grid-column:1/-1 }
  .head>:last-child { display:none }
}
@media (max-width:640px) {
  main { padding:18px 12px }
  #cards { grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
  #cards strong { font-size:23px }
  #cards button,#filters,.grid,footer,.line,.body { padding:10px 12px }
  .head { display:none }
  .grid { grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
  .grid>:first-child { grid-column:1/-1 }
  input,select { padding:7px; font-size:16px }
  details { border-top:1px solid var(--line) }
}
</style>
</head>
<body>
<main>
  <header>
    <div><h1>Node.js 公开路径逐项复核</h1><p id="versions"></p></div>
    <nav aria-label="相关报告">
      <a href="dashboard.html">兼容性总览</a><a href="api-review.md">复核说明</a>
      <a href="api-review.csv">CSV 表格</a><a href="api-review.json">完整 JSON</a>
    </nav>
  </header>
  <div id="cards" role="group" aria-label="按整条路径的证据筛选"></div>
  <p id="overview"></p>
  <p id="selection" class="warn" hidden></p>
  <p class="hint">结构只核对可见导出。点击上方计数筛选整条路径的证据，再次点击取消。正向操作仅说明已通过的分支和运行条件。</p>
  <section aria-label="逐项复核记录">
    <div id="filters">
      <label>查找路径或用例<input type="search" id="query" placeholder="输入 API 路径、用例名、分支或差异"></label>
      <label>所属模块<select id="module"></select></label>
      <label>导出结构<select id="structure"></select></label>
      <label>运行条件<select id="mode"></select></label>
      <label>启动参数<select id="flag"></select></label>
      <label>样本类型<select id="type"></select></label>
      <label>样本结果<select id="status"></select></label>
    </div>
    <div class="line">
      <span id="matches" role="status" aria-live="polite"></span>
      <button id="reset">清空筛选</button>
    </div>
    <div class="grid head" aria-hidden="true"><span>API 路径 · 展开查看详情</span><span>导出结构</span><span>整条路径证据</span><span>匹配样本</span></div>
    <div id="rows"></div>
    <p id="empty" hidden>没有符合条件的路径。请调整筛选条件。</p>
    <footer>
      <span id="position"></span>
      <nav aria-label="翻页"><button id="prev">上一页</button><button id="next">下一页</button></nav>
    </footer>
  </section>
  <p id="stamp"></p>
  <noscript>启用 JavaScript 即可查看筛选结果，也可直接打开 CSV 或 JSON 文件。</noscript>
</main>
<script type="application/json" id="review">${data}</script>
<script>(${renderRows.toString()})()</script>
</body>
</html>
`
}

// 代码随 HTML 内嵌，仅使用浏览器标准 DOM，不读取本地目录或网络。
function renderRows() {
  const get = id => document.getElementById(id)
  const { rows, metadata, summary, modes, baseline } = JSON.parse(get('review').textContent)
  const modeNames = new Map(Object.entries(modes ?? {}))
  const outcomes = new Map([
    ['direct', '正向操作'], ['value', '仅取值或身份'], ['restricted', '错误或警告分支'],
    ['boundary', '仅边界观察'], ['borrowed', '仅借用接收者'], ['pending', '待验证'],
  ])
  const labels = new Map([
    ...outcomes,
    ['PASS', '一致'], ['PARTIAL', '部分差异'], ['PLATFORM_LIMITED', '平台限制'], ['MISSING', '缺失'],
    ['FAIL', '失败'], ['TIMEOUT', '超时'], ['CRASH', '崩溃'], ['SKIP', '跳过'], ['ERROR', '执行错误'],
    ['NOT_LISTED', '未收录'], ['UNTESTED', '未测试'], ['UNSUPPORTED', '不支持'], ['STUB', '占位'],
    ['call', '调用'], ['constructor', '构造'], ['getter', '读取属性'], ['setter', '设置属性'],
    ['event', '事件'], ['warning', '警告'], ['error', '预期错误'], ['scenario', '关联场景观察'],
    ['none', '无操作证据'], ['absent', '未收录'], ['warningOnly', '警告行为'], ['errorOnly', '仅预期错误'],
    ['errorWithValue', '预期错误及取值或身份'], ['borrowedOnly', '仅借用'], ['borrowedWithValue', '借用及取值'],
    ['errorAndBorrowed', '错误及借用'],
  ])
  const label = key => labels.get(key) ?? key ?? '未记录'
  const tone = key => {
    if (['PASS', 'direct'].includes(key)) return 'good'
    if (['MISSING', 'FAIL', 'ERROR', 'CRASH', 'TIMEOUT'].includes(key)) return 'bad'
    if (['PARTIAL', 'PLATFORM_LIMITED', 'restricted', 'borrowed', 'boundary'].includes(key)) return 'warn'
    return ''
  }
  const join = values => values.filter(value => value != null && value !== '').join(' · ')
  const text = value => typeof value === 'string' ? value : JSON.stringify(value)
  const node = (name, value, css) => {
    const element = document.createElement(name)
    if (value != null) element.textContent = value
    if (css) element.className = css
    return element
  }
  const tag = (value, color) => node('span', value, 'tag ' + (color ?? ''))
  const typeOf = sample => sample.scenario ? 'scenario' : sample.type
  const condition = mode => join([mode, modeNames.get(mode)])
  const time = metadata.generatedAt ?? ''
  get('versions').textContent = join([
    'Node.js ' + (metadata.referenceVersion ?? '—'), metadata.platform, metadata.sdk && 'API ' + metadata.sdk,
    metadata.arch, metadata.targetVersion,
  ])
  get('stamp').textContent = join(['生成时间 ' + time, baseline?.generatedAt && '对照基线 ' + baseline.generatedAt])
  const index = rows.map(row => ({
    row,
    samples: [...row.tests, ...row.boundaries],
    search: [row.module, row.id, ...row.notes, ...row.differences.map(text)].join(' ').toLowerCase(),
  }))
  const controls = ['module', 'structure', 'mode', 'flag', 'type', 'status'].map(get)
  function options(id, heading, values, describe = value => value) {
    const select = get(id)
    function option(value, title) {
      const item = node('option', title)
      item.value = value
      select.append(item)
    }
    option('', heading)
    for (const value of [...new Set(values)].filter(Boolean).sort()) option(value, describe(value))
    select.value = ''
  }
  const all = index.flatMap(item => item.samples)
  const names = new Set(rows.map(item => item.module))
  options('module', '全部模块', names)
  options('structure', '全部结构', rows.map(item => item.status), label)
  options('mode', '全部运行条件', all.map(item => item.mode), condition)
  options('flag', '全部启动参数', all.flatMap(item => item.flags ?? []))
  options('type', '全部样本类型', all.map(typeOf), key => key === 'boundary' ? '能力边界观察' : label(key))
  options('status', '全部结果', all.map(item => item.status), key => key === 'PASS' ? '通过' : label(key))
  get('overview').textContent = join([
    names.size + ' 个模块', rows.length + ' 条公开路径', metadata.tests != null ? metadata.tests + ' 个用例' : '',
    summary.gainedDirect != null ? '新增正向操作 ' + summary.gainedDirect : '',
    summary.lostDirect != null ? '失去正向操作 ' + summary.lostDirect : '',
  ])
  if (metadata.selection?.length) {
    get('selection').textContent = '本次仅统计所选的 ' + metadata.tests +
      ' 个用例。待验证仅表示本次子集没有通过证据，不能据此判断完整测试计划的覆盖情况。'
    get('selection').hidden = false
  }

  const buttons = new Map()
  let chosen = ''
  for (const [key, title] of outcomes) {
    const button = node('button', title)
    button.append(node('strong', summary[key] ?? 0))
    button.onclick = () => {
      chosen = chosen === key ? '' : key
      filter()
    }
    buttons.set(key, button)
    get('cards').append(button)
  }

  function showSample(sample) {
    const item = node('div', null, 'record')
    const tags = node('div', null, 'tags')
    const result = sample.verified ? '双端已核对' : sample.observed ? '仅观察' : '未核实'
    tags.append(tag(sample.scenario ? '关联场景' : sample.type === 'boundary' ? '能力边界' : label(sample.type)),
      tag(result, sample.verified ? 'good' : 'warn'),
      tag('对照 ' + (sample.status === 'PASS' ? '通过' : label(sample.status)), tone(sample.status)))
    for (const [name, state] of [['Node.js', sample.reference], ['Android', sample.target]]) {
      tags.append(tag(name + ' ' + (state === 'PASS' ? '通过' : label(state)), tone(state)))
    }
    item.append(node('code', sample.id), tags)
    if (sample.branch) item.append(node('p', '分支 ' + sample.branch))
    item.append(node('p', '运行条件 ' + condition(sample.mode)))
    if (sample.flags?.length) item.append(node('code', '启动参数 ' + sample.flags.join(' ')))
    if (sample.measurement?.node) item.append(node('p', 'Node.js 测量范围 ' + sample.measurement.node))
    if (sample.measurement?.android) item.append(node('p', 'Android 测量范围 ' + sample.measurement.android))
    if (sample.reason) item.append(node('p', sample.reason))
    return item
  }

  function showRow({ row, samples, selected }) {
    const detail = node('details')
    const header = node('summary', null, 'grid')
    const title = node('b', row.id)
    title.append(node('small', join([row.module, row.kind, row.inheritedDepth && '继承层级 ' + row.inheritedDepth])))
    const structure = node('span')
    structure.append(tag(label(row.status), tone(row.status)))
    const verdict = node('span')
    verdict.append(tag(label(row.outcome), tone(row.outcome)))
    if (row.boundaries.some(item => item.observed && item.status === 'PLATFORM_LIMITED')) {
      verdict.append(node('small', '已观察到平台差异', 'warn'))
    }
    if (row.classification !== row.outcome && row.classification !== 'none') {
      verdict.append(node('small', label(row.classification)))
    }
    const count = node('span', selected.length + ' / ' + samples.length + ' 条')
    const kinds = [...new Set(selected.map(item => item.scenario ? '关联场景' : item.type === 'boundary' ? '观察' : label(item.type)))]
    if (kinds.length) count.append(node('small', kinds.join('、')))
    header.append(title, structure, verdict, count)
    detail.append(header)
    detail.ontoggle = () => {
      if (!detail.open) return
      detail.ontoggle = null
      const body = node('div', null, 'body')
      if (row.previous) body.append(node('p', '上次复核 ' + join([label(row.previous.status), label(row.previous.classification)])))
      if (row.constant) {
        body.append(node('code', '常量值 ' + join(['Node.js ' + JSON.stringify(row.constant.reference),
          'Android ' + JSON.stringify(row.constant.target)])))
      }
      if (row.differences.length) body.append(node('p', '结构差异 ' + row.differences.map(text).join('、')))
      for (const note of row.notes) body.append(node('p', note))
      body.append(node('h2', samples.length ? '匹配的样本与分支' : '暂无操作或边界样本'))
      for (const sample of selected) body.append(showSample(sample))
      detail.append(body)
    }
    return detail
  }

  const size = 40
  let page = 0
  let matches = []
  function render() {
    const start = page * size
    const end = Math.min(start + size, matches.length)
    get('rows').replaceChildren(...matches.slice(start, end).map(showRow))
    get('empty').hidden = matches.length > 0
    get('matches').textContent = '匹配 ' + matches.length + ' / ' + rows.length + ' 条路径'
    get('position').textContent = matches.length ? '显示第 ' + (start + 1) + '–' + end + ' 条，共 ' + matches.length + ' 条' : '无匹配结果'
    get('prev').disabled = page === 0
    get('next').disabled = end >= matches.length
  }

  function filter() {
    const [module, structure, mode, flag, type, status] = controls.map(control => control.value)
    const query = get('query').value.trim().toLowerCase()
    const bySample = mode || flag || type || status
    for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(chosen === key))
    matches = []
    for (const item of index) {
      const { row, samples } = item
      if (module && row.module !== module || structure && row.status !== structure || chosen && row.outcome !== chosen) continue
      const byName = !query || item.search.includes(query)
      // 多个样本条件必须命中同一份用例，不把不同模式的成功操作和错误分支拼在一起。
      const selected = !bySample && byName ? samples : samples.filter(sample =>
        (!mode || sample.mode === mode) && (!flag || sample.flags?.includes(flag)) &&
        (!type || typeOf(sample) === type) && (!status || sample.status === status) &&
        (byName || [sample.id, sample.branch, sample.reason, ...(sample.flags ?? []), condition(sample.mode),
          sample.measurement?.node, sample.measurement?.android].join(' ').toLowerCase().includes(query)))
      if ((!byName || bySample) && !selected.length) continue
      matches.push({ row, samples, selected })
    }
    page = 0
    render()
  }
  get('query').oninput = filter
  for (const control of controls) control.onchange = filter
  get('reset').onclick = () => {
    chosen = ''
    get('query').value = ''
    for (const control of controls) control.value = ''
    filter()
  }
  get('prev').onclick = () => { page--; render() }
  get('next').onclick = () => { page++; render() }
  filter()
}
