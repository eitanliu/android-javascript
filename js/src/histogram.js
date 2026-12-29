import { encode, Tokenizer, Type } from 'cborg'
import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType } from './platform-operations'
import { constructorNames } from './properties'
import { checkConfidence, meanInterval, percentileRanks, ranks, welch } from './histogram-statistics'
import { qrde } from './histogram-density'

const empty = 2n ** 63n - 1n
const states = new WeakMap()
const permission = Symbol()

function invalid(code = 'ERR_INVALID_ARG_VALUE', message = 'Invalid histogram export data') {
  const ErrorType = code === 'ERR_OUT_OF_RANGE' ? RangeError : code === 'ERR_INVALID_STATE' ? Error : TypeError
  throw Object.assign(new ErrorType(message), { code })
}

function stateOf(value) {
  const state = states.get(value)
  if (!state) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type Histogram')
  return state
}

function integer(value, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) invalid('ERR_OUT_OF_RANGE')
  return value
}

function integer64(value, minimum = 1n, maximum = empty) {
  if (typeof value !== 'bigint') value = BigInt(integer(value, 0))
  if (value < minimum || value > maximum) invalid('ERR_OUT_OF_RANGE')
  return value
}

function magnitude(value) {
  return value.toString(2).length - 1
}

// HDR 直方图在低值区逐个计数，高值区每跨过一组子桶，分辨率扩大一倍。
function layout({ lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3 }) {
  lowest = integer64(lowest)
  highest = integer64(highest, 2n * lowest)
  figures = integer(figures, 1, 5)
  const unit = magnitude(lowest)
  const shift = Math.ceil(Math.log2(10 ** figures))
  const half = 2 ** shift
  return {
    lowest, highest, figures,
    size: Math.max(2, magnitude(highest) - unit - shift + 2) * half,
    index(value) {
      const group = Math.max(0, magnitude(value) - shift - unit)
      return group * half + Number(value >> BigInt(group + unit))
    },
    range(index) {
      const group = Math.max(0, Math.floor(index / half) - 1)
      const width = 1n << BigInt(group + unit)
      const low = BigInt(index - group * half) * width
      return { low, high: low + width - 1n, mid: low + width / 2n }
    },
  }
}

function entries(state, physical = false) {
  const rows = [...state.bins]
  if (physical && state.offset) {
    for (const row of rows) row[0] = (row[0] - state.offset + state.layout.size) % state.layout.size
  }
  return rows.sort(([left], [right]) => left - right)
}

// 原生 arm64 的加权更新只舍入一次。保留乘法残差和相加时丢失的低位，避免导出后逐次漂移。
function weighted(previous, delta, alpha) {
  const product = delta * alpha
  const sum = previous + product
  const split = 2 ** 27 + 1
  const high = delta * split - (delta * split - delta)
  const weight = alpha * split - (alpha * split - alpha)
  const low = delta - high
  const tail = alpha - weight
  const productError = ((high * weight - product + low * weight) + high * tail) + low * tail
  const difference = sum - previous
  const sumError = (previous - (sum - difference)) + (product - difference)
  return sum + (productError + sumError)
}

function sample(state, value) {
  if (value > state.layout.highest) {
    state.exceeds++
    return false
  }
  if (state.alpha) {
    const alpha = state.count ? state.alpha : 1
    const delta = Number(value) - state.average
    state.average = weighted(state.average, delta, alpha)
    state.variance = (1 - alpha) * (state.variance + alpha * delta * delta)
    if (state.threshold > 0) state.rate = weighted(state.rate, Number(value > state.threshold) - state.rate, alpha)
  }
  return true
}

function record(state, value, count = 1n) {
  if (value > state.layout.highest) {
    state.exceeds += count
    return
  }
  const key = state.layout.index(value)
  state.bins.set(key, (state.bins.get(key) ?? 0n) + count)
  state.count += count
  if (value < state.min) state.min = value
  if (value > state.max) state.max = value
}

function checkPercent(percent) {
  if (typeof percent !== 'number') invalid('ERR_INVALID_ARG_TYPE')
  if (!(percent > 0 && percent <= 100)) invalid('ERR_OUT_OF_RANGE')
}

function binAt(state, percent) {
  let remaining = BigInt(Math.max(1, Math.round(percent * Number(state.count) / 100)))
  for (const [key, count] of entries(state)) {
    remaining -= count
    if (remaining <= 0n) return state.layout.range(key)
  }
  // 没有样本时仍按首桶计算，lowest 为 4 时百分位上界是 3。
  return state.layout.range(0)
}

function buckets(state, initial, next) {
  const result = new Map()
  let limit = initial
  let total = 0n
  for (const [index, count] of entries(state)) {
    const value = state.layout.range(index).low
    while (value > limit) {
      result.set(limit, Number(total))
      total = 0n
      limit = next(limit)
    }
    total += count
  }
  if (total) result.set(limit, Number(total))
  return result
}

function refreshBounds(state) {
  const rows = entries(state)
  state.min = rows.length ? state.layout.range(rows[0][0]).low : empty
  state.max = rows.length ? state.layout.range(rows.at(-1)[0]).high : 0n
}

function subtract(state, source, strict) {
  const earlier = 'other contains values that are not in the histogram'
  if (strict && source.exceeds > state.exceeds) invalid('ERR_INVALID_ARG_VALUE', earlier)
  // Node 按物理桶逐项相减，超过本直方图布局的桶不参与普通 subtract。
  for (const [physical, count] of entries(source, true)) {
    if (physical >= state.layout.size) break
    const index = (physical + state.offset) % state.layout.size
    const own = state.bins.get(index) ?? 0n
    if (strict && count > own) invalid('ERR_INVALID_ARG_VALUE', earlier)
    state.count -= count > own ? own : count
    if (own <= count) state.bins.delete(index)
    else state.bins.set(index, own - count)
  }
  state.exceeds = state.exceeds > source.exceeds ? state.exceeds - source.exceeds : 0n
  refreshBounds(state)
}

function otherState(value) {
  if (!states.has(value)) invalidArgumentType('other', 'an instance of Histogram', value)
  return states.get(value)
}

function compareRanks(receiver, other) {
  const left = stateOf(receiver)
  const right = otherState(other)
  if (left === right || !left.count || !right.count) return ranks([], [], 0, 0)
  return ranks(entries(left, true), entries(right, true), Number(left.count), Number(right.count))
}

// 统计检验使用样本方差，而公开 stddev 返回总体标准差。
function statistics(state) {
  const count = Number(state.count)
  const bins = entries(state).map(([key, size]) => [Number(state.layout.range(key).mid), Number(size)])
  const mean = bins.reduce((sum, [value, weight]) => sum + value * weight, 0) / count
  const variance = bins.reduce((sum, [value, weight]) => sum + (value - mean) ** 2 * weight, 0) / (count - 1)
  return { mean, count, variance }
}

class Histogram {
  constructor(token = undefined, state) {
    if (token !== permission) invalid('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor')
    states.set(this, state)
  }
  [inspect.custom](depth, options) {
    if (depth < 0) return options.stylize('[' + this.constructor.name + ']', 'special')
    const { min, max, mean, exceeds, stddev, skewness, kurtosis, count, percentiles } = this
    const values = { min, max, mean, exceeds, stddev, skewness, kurtosis, count, percentiles }
    return 'Histogram ' + inspect(values, { ...options, depth: options.depth == null ? null : options.depth - 1 })
  }
  get count() {
    return Number(this.countBigInt)
  }
  get countBigInt() {
    return states.get(this).count
  }
  get exceeds() {
    return Number(this.exceedsBigInt)
  }
  get exceedsBigInt() {
    return states.get(this).exceeds
  }
  get min() {
    return Number(this.minBigInt)
  }
  get minBigInt() {
    const { layout, min } = stateOf(this)
    return min === empty ? empty : layout.range(layout.index(min)).low
  }
  get max() {
    return Number(this.maxBigInt)
  }
  get maxBigInt() {
    const { layout, max } = stateOf(this)
    return max ? layout.range(layout.index(max)).high : 0n
  }
  #moment(mean, order) {
    const { layout, bins, count } = states.get(this)
    let sum = 0
    for (const [index, size] of bins) sum += (Number(layout.range(index).mid) - mean) ** order * Number(size)
    return sum / Number(count)
  }
  get mean() {
    return this.#moment(0, 1)
  }
  meanCI(options = {}) {
    const state = stateOf(this)
    const confidence = checkConfidence(options)
    const { mean, count, variance } = statistics(state)
    return meanInterval(mean, count, variance, confidence)
  }
  welchTest(other, options = {}) {
    const left = stateOf(this)
    const right = otherState(other)
    const confidence = checkConfidence(options)
    if (left === right) return welch({ count: 0 }, { count: 0 }, confidence)
    return welch(statistics(left), statistics(right), confidence)
  }
  cohensD(other) {
    const left = stateOf(this)
    const right = otherState(other)
    if (left === right || left.count < 2n || right.count < 2n) return 0
    const a = statistics(left)
    const b = statistics(right)
    const pooled = ((a.count - 1) * a.variance + (b.count - 1) * b.variance) / (a.count + b.count - 2)
    return pooled ? (a.mean - b.mean) / Math.sqrt(pooled) : 0
  }
  ksTest(other) {
    return compareRanks(this, other).distance
  }
  cliffsD(other) {
    return compareRanks(this, other).cliffs
  }
  mannWhitneyTest(other) {
    return compareRanks(this, other).mannWhitney
  }
  qrde(options = {}) {
    return qrde(stateOf(this), options)
  }
  get stddev() {
    return Math.sqrt(this.#moment(this.mean, 2))
  }
  get skewness() {
    return this.count >= 3 && this.stddev ? this.#moment(this.mean, 3) / this.stddev ** 3 : 0
  }
  get kurtosis() {
    return this.count >= 4 && this.stddev ? this.#moment(this.mean, 4) / this.stddev ** 4 - 3 : 0
  }
  get ewmaMean() {
    return states.get(this).average
  }
  get ewmaStddev() {
    return Math.sqrt(states.get(this).variance)
  }
  get ewmaErrorRate() {
    return states.get(this).rate
  }
  burnRate(sloTarget) {
    if (typeof sloTarget !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    if (!(sloTarget > 0 && sloTarget < 1)) invalid('ERR_OUT_OF_RANGE')
    return this.ewmaErrorRate / (1 - sloTarget)
  }
  get resetCount() {
    return stateOf(this).resets
  }
  reset() {
    const state = states.get(this)
    state.bins.clear()
    Object.assign(state, {
      count: 0n, min: empty, max: 0n, exceeds: 0n, last: undefined, resets: state.resets + 1,
      average: 0, variance: 0, rate: 0, offset: 0, ratio: 1,
    })
  }
  countAt(value) {
    if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    if (!Number.isFinite(value) || value < 0) return 0
    const { bins, layout } = states.get(this)
    return Number(bins.get(layout.index(BigInt(Math.trunc(value)))) ?? 0n)
  }
  cdf(value) {
    if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    const { bins, layout, count } = states.get(this)
    if (!count || value < 0 || Number.isNaN(value)) return 0
    if (value === Infinity) return 1
    const limit = layout.index(BigInt(Math.trunc(value)))
    let total = 0n
    for (const [index, size] of bins) if (index <= limit) total += size
    return Number(total) / Number(count)
  }
  ccdf(value) {
    return 1 - this.cdf(value)
  }
  linearBuckets(step) {
    integer(step)
    return buckets(states.get(this), step, limit => limit + step)
  }
  logBuckets(first, base) {
    integer(first)
    if (typeof base !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    if (!(base > 1)) invalid('ERR_OUT_OF_RANGE')
    return buckets(states.get(this), first, limit => Math.max(limit + 1, Math.floor(limit * base)))
  }
  percentile(percent) {
    return Number(this.percentileBigInt(percent))
  }
  percentileCI(percentile, options = {}) {
    const state = stateOf(this)
    checkPercent(percentile)
    const confidence = checkConfidence(options)
    const value = Number(binAt(state, percentile).high)
    if (state.count < 2n) return { __proto__: null, value, lower: value, upper: value }
    const [first, last] = percentileRanks(state.count, percentile, confidence)
    const at = rank => Number(binAt(state, rank)[rank === 0 ? 'low' : 'high'])
    return { __proto__: null, value, lower: at(first), upper: at(last) }
  }
  percentileBigInt(percent) {
    checkPercent(percent)
    return binAt(states.get(this), percent).high
  }
  percentilesAt(values) {
    if (!Array.isArray(values)) invalid('ERR_INVALID_ARG_TYPE')
    return new Map(values.map(percent => [percent, this.percentile(percent)]))
  }
  get percentiles() {
    return new Map([...this.percentilesBigInt].map(([key, value]) => [key, Number(value)]))
  }
  get percentilesBigInt() {
    const state = states.get(this)
    const results = new Map()
    // 批量表使用累计占比首次达到目标的桶下界，不能套用单点查询的四舍五入秩及桶上界。
    let total = 0n
    let last = 0n
    let percent = 0
    for (const [index, count] of entries(state)) {
      total += count
      last = state.layout.range(index).low
      const reached = Number(total) * 100 / Number(state.count)
      while (percent < 100 && percent <= reached) {
        results.set(percent, last)
        if (total === state.count) break
        percent = (100 + percent) / 2
      }
    }
    results.set(100, last)
    return results
  }
  snapshot() {
    const state = stateOf(this)
    return new Histogram(permission, { ...state, bins: new Map(state.bins) })
  }
  diff(other) {
    const current = stateOf(this)
    const previous = states.get(other)
    if (!previous) invalidArgumentType('other', 'an instance of Histogram', other)
    if (current.offset !== previous.offset ||
        ['lowest', 'highest', 'figures'].some(key => current.layout[key] !== previous.layout[key])) {
      invalid('ERR_INVALID_ARG_VALUE', 'other must have the same configuration as the histogram')
    }
    if (current.resets !== previous.resets) {
      invalid('ERR_INVALID_STATE', 'Values were removed from the histogram after other was taken')
    }
    const delta = { ...current, bins: new Map(current.bins), resets: 0, last: undefined,
      alpha: 0, average: 0, variance: 0, rate: 0, threshold: 0 }
    subtract(delta, previous, true)
    return new Histogram(permission, delta)
  }
  export() {
    const state = states.get(this)
    const { lowest, highest, figures, size } = state.layout
    const data = []
    let last = 0
    for (const [index, count] of entries(state, true)) {
      data.push(index - last, count)
      last = index
    }
    const fields = new Map([
      [0, 1], [1, lowest], [2, highest], [3, figures], [4, state.count], [5, state.min],
      [6, state.max], [7, state.offset], [8, state.ratio], [9, size], [10, data],
    ])
    if (state.alpha) fields.set(11, new Map([
      [0, state.alpha], [1, state.average], [2, state.variance], [3, state.rate], [4, state.threshold],
    ]))
    return encode(fields, { float64: true })
  }
  toJSON() {
    const { count, min, max, mean, exceeds, stddev, skewness, kurtosis } = this
    const { ewmaMean, ewmaStddev, ewmaErrorRate } = this
    return { count, min, max, mean, exceeds, stddev, skewness, kurtosis, ewmaMean, ewmaStddev, ewmaErrorRate,
      percentiles: Object.fromEntries(this.percentiles) }
  }
}

class RecordableHistogram extends Histogram {
  record(value) {
    const state = states.get(this)
    const sampleValue = integer64(value)
    if (sample(state, sampleValue)) record(state, sampleValue)
  }
  recordDelta() {
    const state = states.get(this)
    const current = performance.now()
    if (state.last != null) this.record(Math.max(1, Math.round((current - state.last) * 1e6)))
    state.last = current
  }
  recordCorrected(value, interval) {
    if (typeof value !== typeof interval) invalid('ERR_INVALID_ARG_TYPE')
    const step = integer64(interval)
    const state = states.get(this)
    let remaining = integer64(value)
    if (!sample(state, remaining)) return
    // 同一桶的样本一起计入，避免按大数值跨度循环。
    do {
      const low = state.layout.range(state.layout.index(remaining)).low
      const count = remaining < step ? 1n : (remaining - (low > step ? low : step)) / step + 1n
      record(state, remaining, count)
      remaining -= count * step
    } while (remaining >= step)
    if (remaining + step < state.min) state.min = remaining + step
  }
  subtract(other) {
    const target = stateOf(this)
    if (!(other instanceof RecordableHistogram)) invalidArgumentType('other', 'an instance of RecordableHistogram', other)
    subtract(target, stateOf(other), false)
    target.resets++
  }
  add(other) {
    const source = states.get(other)
    if (!(other instanceof RecordableHistogram)) invalid('ERR_INVALID_ARG_TYPE')
    const target = states.get(this)
    for (const [key, count] of source.bins) {
      const value = source.layout.range(key).low
      if (value <= target.layout.highest) record(target, value, count)
    }
  }
}

const monitors = new WeakMap()

function monitorOf(value) {
  const monitor = monitors.get(value)
  if (!monitor) invalid('ERR_INVALID_THIS', 'Value of "this" must be of type ELDHistogram')
  return monitor
}

class ELDHistogram extends Histogram {
  enable() {
    const monitor = monitorOf(this)
    if (monitor.timer !== undefined) return false
    let last = monitor.now()
    const sample = () => {
      const current = monitor.now()
      const elapsed = Math.round((current - last) * 1e6)
      if (elapsed > 0) monitor.recorder.record(elapsed)
      last = current
    }
    if (monitor.turns) {
      monitor.turns.add(sample)
      monitor.timer = sample
    } else {
      monitor.timer = setInterval(sample, monitor.resolution)
      monitor.timer.unref()
    }
    return true
  }
  disable() {
    const monitor = monitorOf(this)
    if (monitor.timer === undefined) return false
    if (monitor.turns) monitor.turns.delete(monitor.timer)
    else clearInterval(monitor.timer)
    monitor.timer = undefined
    return true
  }
  [Symbol.dispose]() {
    this.disable()
  }
}

// 与记录器共享真实采样状态，调用方获得只允许查询、启停和释放的延迟直方图。
export function delayHistogram(resolution, now, turns) {
  // 延迟以纳秒记录。Node 的循环监视器以 1 微秒为最低可辨值，最高按有符号 64 位整数计。
  const recorder = createHistogram({ lowest: 1000, highest: empty })
  const result = new ELDHistogram(permission, states.get(recorder))
  monitors.set(result, { recorder, resolution, now, turns })
  return result
}

constructorNames({ Histogram, RecordableHistogram, ELDHistogram })

// 同一会话中的结构化克隆共享底层计数。snapshot() 则复制计数，监控器副本不能控制采样。
export function cloneHistogram(value) {
  const state = states.get(value)
  if (!state) return
  const Type = value instanceof RecordableHistogram ? RecordableHistogram : Histogram
  return new Type(permission, state)
}

export function createHistogram(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('ERR_INVALID_ARG_TYPE')
  const { halfLife = 0, threshold = 0 } = options
  for (const value of [halfLife, threshold]) {
    if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    if (value < 0) invalid('ERR_OUT_OF_RANGE')
  }
  const alpha = halfLife > 0 ? 1 - 2 ** (-1 / halfLife) : 0
  const state = { layout: layout(options), bins: new Map(), resets: -1, alpha, threshold }
  const histogram = new RecordableHistogram(permission, state)
  histogram.reset()
  return histogram
}

// CBOR 的无符号整数与浮点数可能解码成同一个 JS 值，必须在读取字段时保留原始类型。
function readFields(bytes) {
  const reader = new Tokenizer(bytes, { allowBigInt: true, allowIndefinite: false })
  function read(type) {
    const token = reader.next()
    if (token.type !== type) invalid()
    return token.value
  }
  function number() {
    const token = reader.next()
    if (token.type === Type.uint || (token.type === Type.float && token.encodedLength === 9)) return Number(token.value)
    invalid()
  }
  function fields(weighted) {
    const count = read(Type.map)
    const result = new Map()
    for (let i = 0; i < count; i++) {
      const key = read(Type.uint)
      if (key > (weighted ? 4 : 11) || result.has(key)) invalid()
      if (weighted) result.set(key, key === 4 ? integer64(read(Type.uint), 0n) : number())
      else if (key === 8) result.set(key, number())
      else if (key === 11) result.set(key, fields(true))
      else if (key === 10) {
        const length = read(Type.array)
        if (length % 2 || length > bytes.length - reader.pos()) invalid()
        const data = []
        for (let j = 0; j < length; j++) data.push(read(Type.uint))
        result.set(key, data)
      } else result.set(key, read(Type.uint))
    }
    return result
  }
  return fields(false)
}

export function importHistogram(bytes) {
  if (!(bytes instanceof Uint8Array)) invalidArgumentType('data', 'an instance of Uint8Array', bytes)
  try {
    const map = readFields(bytes)
    if (map.has(0) && map.get(0) !== 1) invalid()
    const histogram = createHistogram({ lowest: map.get(1), highest: map.get(2) ?? empty, figures: map.get(3) })
    const state = states.get(histogram)
    const data = map.get(10) ?? []
    if (state.layout.size !== map.get(9)) invalid()
    state.offset = integer(map.get(7) ?? 0, 0, state.layout.size - 1)
    state.ratio = map.get(8) ?? 1
    if (map.has(11)) {
      const ewma = map.get(11)
      const alpha = ewma.get(0)
      if (alpha > 0) {
        if (alpha < 1) state.alpha = alpha
        state.average = ewma.get(1) ?? 0
        state.variance = ewma.get(2) ?? 0
        state.rate = ewma.get(3) ?? 0
        state.threshold = ewma.get(4) ?? 0
      }
    }
    let index = 0
    for (let i = 0; i < data.length; i += 2) {
      index += integer(data[i], i === 0 ? 0 : 1)
      const count = integer64(data[i + 1], 0n)
      if (index >= state.layout.size || state.count + count > empty) invalid()
      if (count) state.bins.set((index + state.offset) % state.layout.size, count)
      state.count += count
    }
    if (map.has(4) && state.count !== integer64(map.get(4), 0n)) invalid()
    refreshBounds(state)
    if (map.has(5)) state.min = integer64(map.get(5), 0n)
    if (map.has(6)) state.max = integer64(map.get(6), 0n)
    return histogram
  } catch {
    invalid()
  }
}
