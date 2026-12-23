import { decode, encode } from 'cborg'

const empty = 2n ** 63n - 1n
const states = new WeakMap()

function invalid(code = 'ERR_INVALID_ARG_VALUE') {
  const ErrorType = code === 'ERR_OUT_OF_RANGE' ? RangeError : TypeError
  throw Object.assign(new ErrorType('Invalid histogram data'), { code })
}

function integer(value, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value === 'bigint') value = Number(value)
  if (typeof value !== 'number') invalid('ERR_INVALID_ARG_TYPE')
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) invalid('ERR_OUT_OF_RANGE')
  return value
}

function magnitude(value) {
  const power = Math.floor(Math.log2(value))
  return 2 ** power > value ? power - 1 : power
}

// HDR 直方图在低值区逐个计数，高值区每跨过一组子桶，分辨率扩大一倍。
function layout({ lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3 }) {
  lowest = integer(lowest)
  highest = integer(highest, 2 * lowest)
  figures = integer(figures, 1, 5)
  const unit = magnitude(lowest)
  const shift = Math.ceil(Math.log2(10 ** figures))
  const half = 2 ** shift
  return {
    lowest, highest, figures,
    size: Math.max(2, magnitude(highest) - unit - shift + 2) * half,
    index(value) {
      const group = Math.max(0, magnitude(value) - shift - unit)
      return group * half + Math.floor(value / 2 ** (group + unit))
    },
    range(index) {
      const group = Math.max(0, Math.floor(index / half) - 1)
      const width = 2 ** (group + unit)
      const low = (index - group * half) * width
      return { low, high: low + width - 1, mid: low + Math.floor(width / 2) }
    },
  }
}

function entries(state) {
  return [...state.bins].sort(([left], [right]) => left - right)
}

function record(state, value, count = 1) {
  if (value > state.layout.highest) {
    state.exceeds += count
    return
  }
  const key = state.layout.index(value)
  state.bins.set(key, (state.bins.get(key) ?? 0) + count)
  state.count += count
  state.min = Math.min(state.min, value)
  state.max = Math.max(state.max, value)
}

function checkPercent(percent) {
  if (typeof percent !== 'number') invalid('ERR_INVALID_ARG_TYPE')
  if (!(percent > 0 && percent <= 100)) invalid('ERR_OUT_OF_RANGE')
}

function binAt(state, percent) {
  let remaining = Math.max(1, Math.round(percent * state.count / 100))
  for (const [key, count] of entries(state)) {
    remaining -= count
    if (remaining <= 0) return state.layout.range(key)
  }
  return { low: 0, high: 0 }
}

class Histogram {
  constructor(state) {
    states.set(this, state)
  }
  get count() {
    return states.get(this).count
  }
  get countBigInt() {
    return BigInt(this.count)
  }
  get exceeds() {
    return states.get(this).exceeds
  }
  get exceedsBigInt() {
    return BigInt(this.exceeds)
  }
  get min() {
    const { layout, count, min } = states.get(this)
    return count ? layout.range(layout.index(min)).low : Number(empty)
  }
  get minBigInt() {
    return this.count ? BigInt(this.min) : empty
  }
  get max() {
    const { layout, count, max } = states.get(this)
    return count ? layout.range(layout.index(max)).high : 0
  }
  get maxBigInt() {
    return BigInt(this.max)
  }
  #moment(mean, order) {
    const { layout, bins, count } = states.get(this)
    let sum = 0
    for (const [index, size] of bins) sum += (layout.range(index).mid - mean) ** order * size
    return sum / count
  }
  get mean() {
    return this.#moment(0, 1)
  }
  get stddev() {
    return Math.sqrt(this.#moment(this.mean, 2))
  }
  get skewness() {
    return this.stddev ? this.#moment(this.mean, 3) / this.stddev ** 3 : 0
  }
  get kurtosis() {
    return this.stddev ? this.#moment(this.mean, 4) / this.stddev ** 4 - 3 : 0
  }
  get resetCount() {
    return states.get(this).resets
  }
  reset() {
    const state = states.get(this)
    state.bins.clear()
    Object.assign(state, { count: 0, min: Infinity, max: 0, exceeds: 0, last: undefined, resets: state.resets + 1 })
  }
  countAt(value) {
    const { bins, layout } = states.get(this)
    return bins.get(layout.index(value)) ?? 0
  }
  cdf(value) {
    const { bins, layout, count } = states.get(this)
    const limit = layout.index(value)
    let total = 0
    for (const [index, size] of bins) if (index <= limit) total += size
    return total / count
  }
  ccdf(value) {
    return 1 - this.cdf(value)
  }
  percentile(percent) {
    checkPercent(percent)
    return binAt(states.get(this), percent).high
  }
  percentileBigInt(percent) {
    return BigInt(this.percentile(percent))
  }
  percentilesAt(values) {
    if (!Array.isArray(values)) invalid('ERR_INVALID_ARG_TYPE')
    return new Map(values.map(percent => [percent, this.percentile(percent)]))
  }
  get percentiles() {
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
  get percentilesBigInt() {
    return new Map([...this.percentiles].map(([key, value]) => [key, BigInt(value)]))
  }
  snapshot() {
    const state = states.get(this)
    return new Histogram({ ...state, bins: new Map(state.bins) })
  }
  export() {
    const state = states.get(this)
    const { lowest, highest, figures, size } = state.layout
    const data = []
    let last = 0
    for (const [index, count] of entries(state)) {
      data.push(index - last, count)
      last = index
    }
    return encode(new Map([
      [0, 1], [1, lowest], [2, highest], [3, figures], [4, this.count], [5, this.count ? state.min : empty],
      [6, state.max], [7, 0], [8, 1], [9, size], [10, data],
    ]))
  }
  toJSON() {
    const { count, min, max, mean, exceeds, stddev, skewness, kurtosis } = this
    return { count, min, max, mean, exceeds, stddev, skewness, kurtosis, percentiles: Object.fromEntries(this.percentiles) }
  }
}

class RecordableHistogram extends Histogram {
  record(value) {
    record(states.get(this), integer(value))
  }
  recordDelta() {
    const state = states.get(this)
    const current = performance.now()
    if (state.last != null) this.record(Math.max(1, Math.round((current - state.last) * 1e6)))
    state.last = current
  }
  recordCorrected(value, interval) {
    if (typeof value !== typeof interval) invalid('ERR_INVALID_ARG_TYPE')
    const step = integer(interval)
    const state = states.get(this)
    let remaining = integer(value)
    // 同一桶的样本一起计入，避免按大数值跨度循环。
    do {
      const low = state.layout.range(state.layout.index(remaining)).low
      const count = Math.max(1, Math.floor((remaining - Math.max(low, step)) / step) + 1)
      record(state, remaining, count)
      remaining -= count * step
    } while (remaining >= step)
  }
  add(other) {
    const source = states.get(other)
    if (!source) invalid('ERR_INVALID_ARG_TYPE')
    for (const [key, count] of source.bins) record(states.get(this), source.layout.range(key).low, count)
  }
}

export function createHistogram(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('ERR_INVALID_ARG_TYPE')
  const state = { layout: layout(options), bins: new Map(), resets: -1 }
  const histogram = new RecordableHistogram(state)
  histogram.reset()
  return histogram
}

export function importHistogram(bytes) {
  if (!(bytes instanceof Uint8Array)) invalid('ERR_INVALID_ARG_TYPE')
  try {
    const map = decode(bytes, { useMaps: true, allowIndefinite: false, rejectDuplicateMapKeys: true })
    if (!(map instanceof Map) || map.size !== 11 || map.get(0) !== 1 || map.get(7) !== 0 || map.get(8) !== 1) invalid()
    const histogram = createHistogram({ lowest: map.get(1), highest: map.get(2), figures: map.get(3) })
    const state = states.get(histogram)
    const data = map.get(10)
    if (state.layout.size !== map.get(9) || !Array.isArray(data) || data.length % 2) invalid()
    let index = 0
    for (let i = 0; i < data.length; i += 2) {
      index += integer(data[i], i === 0 ? 0 : 1)
      const count = integer(data[i + 1])
      if (index >= state.layout.size || !Number.isSafeInteger(state.count + count)) invalid()
      state.bins.set(index, count)
      state.count += count
    }
    if (state.count !== map.get(4)) invalid()
    if (state.count) {
      state.min = integer(map.get(5), 0, state.layout.highest)
      state.max = integer(map.get(6), state.min, state.layout.highest)
      if (state.layout.index(state.min) !== data[0] || state.layout.index(state.max) !== index) invalid()
    }
    return histogram
  } catch {
    invalid()
  }
}
