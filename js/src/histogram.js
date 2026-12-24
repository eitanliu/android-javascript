import { decode, encode } from 'cborg'

const empty = 2n ** 63n - 1n
const states = new WeakMap()

function invalid(code = 'ERR_INVALID_ARG_VALUE') {
  const ErrorType = code === 'ERR_OUT_OF_RANGE' ? RangeError : TypeError
  throw Object.assign(new ErrorType('Invalid histogram data'), { code })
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
  return { low: 0n, high: 0n }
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

function subtract(state, source, strict) {
  if (!source) invalid('ERR_INVALID_ARG_TYPE')
  for (const [key, count] of source.bins) {
    const index = state.layout.index(source.layout.range(key).low)
    const own = state.bins.get(index) ?? 0n
    if (strict && count > own) invalid()
    state.count -= count > own ? own : count
    if (own <= count) state.bins.delete(index)
    else state.bins.set(index, own - count)
  }
  const rows = entries(state)
  state.min = rows.length ? state.layout.range(rows[0][0]).low : empty
  state.max = rows.length ? state.layout.range(rows.at(-1)[0]).high : 0n
}

class Histogram {
  constructor(state) {
    states.set(this, state)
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
    const { layout, count, min } = states.get(this)
    return count ? layout.range(layout.index(min)).low : empty
  }
  get max() {
    return Number(this.maxBigInt)
  }
  get maxBigInt() {
    const { layout, count, max } = states.get(this)
    return count ? layout.range(layout.index(max)).high : 0n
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
    return states.get(this).resets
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
    if (this.count) {
      const last = binAt(state, 100).low
      for (let percent = 0; percent < 100; percent = (100 + percent) / 2) {
        const value = binAt(state, percent).low
        results.set(percent, value)
        if (value === last) break
      }
    }
    results.set(100, binAt(state, 100).low)
    return results
  }
  snapshot() {
    const state = states.get(this)
    return new Histogram({ ...state, bins: new Map(state.bins) })
  }
  diff(other) {
    const copy = this.snapshot()
    const state = states.get(copy)
    subtract(state, states.get(other), true)
    Object.assign(state, { alpha: 0, average: 0, variance: 0, rate: 0, threshold: 0, exceeds: 0n })
    return copy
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
    if (!(other instanceof RecordableHistogram)) invalid('ERR_INVALID_ARG_TYPE')
    subtract(states.get(this), states.get(other), false)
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

export function createHistogram(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('ERR_INVALID_ARG_TYPE')
  const { halfLife = 0, threshold = 0 } = options
  for (const value of [halfLife, threshold]) {
    if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
    if (value < 0) invalid('ERR_OUT_OF_RANGE')
  }
  const alpha = halfLife > 0 ? 1 - 2 ** (-1 / halfLife) : 0
  const state = { layout: layout(options), bins: new Map(), resets: -1, alpha, threshold }
  const histogram = new RecordableHistogram(state)
  histogram.reset()
  return histogram
}

export function importHistogram(bytes) {
  if (!(bytes instanceof Uint8Array)) invalid('ERR_INVALID_ARG_TYPE')
  try {
    const map = decode(bytes, { useMaps: true, allowIndefinite: false, rejectDuplicateMapKeys: true })
    if (!(map instanceof Map) || map.size !== (map.has(11) ? 12 : 11) || map.get(0) !== 1) invalid()
    const histogram = createHistogram({ lowest: map.get(1), highest: map.get(2), figures: map.get(3) })
    const state = states.get(histogram)
    const data = map.get(10)
    if (state.layout.size !== map.get(9) || !Array.isArray(data) || data.length % 2) invalid()
    state.offset = integer(map.get(7), 0, state.layout.size - 1)
    state.ratio = map.get(8)
    if (!Number.isFinite(state.ratio) || state.ratio <= 0) invalid()
    if (map.has(11)) {
      const ewma = map.get(11)
      if (!(ewma instanceof Map) || ewma.size !== 5) invalid()
      const values = [0, 1, 2, 3, 4].map(key => ewma.get(key))
      if (!values.every(value => Number.isFinite(value) && value >= 0) || values[0] > 1 || values[3] > 1) invalid()
      ;[state.alpha, state.average, state.variance, state.rate, state.threshold] = values
    }
    let index = 0
    for (let i = 0; i < data.length; i += 2) {
      index += integer(data[i], i === 0 ? 0 : 1)
      const count = integer64(data[i + 1])
      if (index >= state.layout.size || state.count + count > empty) invalid()
      state.bins.set((index + state.offset) % state.layout.size, count)
      state.count += count
    }
    if (state.count !== integer64(map.get(4), 0n)) invalid()
    if (state.count) {
      state.min = integer64(map.get(5), 0n)
      state.max = integer64(map.get(6), state.min)
      if (!state.offset && (state.layout.index(state.min) !== data[0] || state.layout.index(state.max) !== index)) invalid()
    }
    return histogram
  } catch {
    invalid()
  }
}
