import { inspect } from 'node-inspect-extracted'
import { failure, invalidArgumentType } from './platform-operations'
import { betaDistribution, checkOptions, clamp } from './histogram-statistics'

function range(name, value, min, max, integer = false) {
  if (typeof value !== 'number') invalidArgumentType(name, 'of type number', value)
  const fraction = integer && !Number.isInteger(value)
  if (fraction || !(value >= min && value <= max)) {
    const limit = fraction ? 'an integer' : '>= ' + min + ' && <= ' + max
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "' + name + '" is out of range. It must be ' + limit + '. Received ' + inspect(value))
  }
}

function invalid(name, value, reason) {
  throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
    "The property '" + name + "' " + reason + '. Received ' + inspect(value))
}

function boundaries(bins, probabilities) {
  if (probabilities === undefined) {
    const size = bins ?? 100
    range('options.bins', size, 1, 1000, true)
    return Float64Array.from({ length: size + 1 }, (_, i) => i / size)
  }
  if (!Array.isArray(probabilities)) invalidArgumentType('options.probabilities', 'an instance of Array', probabilities)
  const length = probabilities.length
  if (length < 2) invalid('options.probabilities', probabilities, 'must have a length of at least 2')
  range('options.probabilities.length', length, 2, 1001)
  const result = new Float64Array(length)
  for (let i = 0; i < length; i++) {
    const p = probabilities[i]
    range('options.probabilities[' + i + ']', p, 0, 1)
    if (i && p <= result[i - 1]) invalid('options.probabilities', probabilities, 'must be strictly increasing')
    result[i] = p
  }
  if (result[0] !== 0 || result[length - 1] !== 1) {
    invalid('options.probabilities', probabilities, 'must start with 0 and end with 1')
  }
  return result
}

const cached = new WeakMap()

// 在返回 Promise 之前截取稀疏 HDR 桶。增删、重置后不得复用旧的累计秩。
function capture(state, cache) {
  const { count, resets, layout } = state
  const old = cache && cached.get(state)
  if (old && old.count === count && old.resets === resets) return old.buckets
  let sum = 0n
  const buckets = [...state.bins].sort(([a], [b]) => a - b).map(([key, size]) => {
    const { low, high, mid } = layout.range(key)
    sum += size
    return {
      value: Number(mid), width: Number(high - low + 1n), repeated: size > 1n,
      share: Number(size) / Number(count), rank: Number(sum) / Number(count),
      remaining: Number(count - sum) / Number(count),
    }
  })
  if (cache) cached.set(state, { count, resets, buckets })
  return buckets
}

function spread(bucket, index, length, mode) {
  const { value, width, repeated } = bucket
  if (!repeated || mode === 'none' || mode === 'hdr' && width === 1) return [value, value]
  return [
    index === 0 && length > 1 ? value : value - width / 2,
    index === length - 1 && length > 1 ? value : value + width / 2,
  ]
}

// Harrell–Davis 估计。上半区直接计算尾概率，避免小权重在浮点减法中丢失。
function estimate(buckets, count, p, bounds) {
  const a = p * (count + 1)
  const b = (1 - p) * (count + 1)
  const lower = betaDistribution(a, b, true)
  const upper = betaDistribution(b, a, true)
  let index = 0
  let end = buckets.length
  const tail = 2 ** -80
  if (end >= 512) {
    // 跳过远尾部的空权重，但保留首个参与计算的区间及其左边界。
    while (index < end) {
      const middle = Math.floor((index + end) / 2)
      if (lower.evaluate(buckets[middle].rank).mass < tail) index = middle + 1
      else end = middle
    }
  }
  const start = index ? buckets[index - 1].rank : 0
  let { mass: left, front } = lower.evaluate(start)
  let right
  let result = bounds[0][0] * left
  for (; index < buckets.length; index++) {
    const bucket = buckets[index]
    const reflected = bucket.rank > lower.split
    const next = reflected ? upper.evaluate(bucket.remaining) : lower.evaluate(bucket.rank)
    let mass
    if (reflected) {
      const remainder = right ?? 1 - left
      right = clamp(next.mass, 0, remainder)
      mass = remainder - right
    } else {
      const cumulative = clamp(next.mass, left, 1)
      mass = cumulative - left
      left = cumulative
    }
    const [min, max] = bounds[index]
    if (min === max) result += min * mass
    else {
      // 桶中均匀展开时，通过 Beta 分布的一阶矩求插值比例。
      const previous = index ? buckets[index - 1].rank : 0
      const moment = (a / (a + b) - previous) * mass - (next.front - front) / (a + b)
      result += min * mass + (max - min) * clamp(moment, 0, bucket.share * mass) / bucket.share
    }
    front = next.front
    if (right <= tail) break
  }
  return result + bounds[bounds.length - 1][1] * (right ?? 1 - left)
}

async function density(buckets, count, probabilities, dequantize) {
  const length = buckets.length ? probabilities.length : 0
  const quantiles = new Float64Array(length)
  const densities = new Float64Array(Math.max(0, length - 1))
  const bounds = buckets.map((bucket, i) => spread(bucket, i, buckets.length, dequantize))
  let corrections = 0
  if (length) {
    const low = bounds[0][0]
    const high = bounds[buckets.length - 1][1]
    quantiles[0] = low
    quantiles[length - 1] = high
    // 当前系统引擎没有 libuv 线程池，在异步任务中计算并定期交还事件循环。
    await new Promise(resolve => setImmediate(resolve))
    let started = performance.now()
    for (let i = 1; i < length; i++) {
      if (i < length - 1) {
        const value = estimate(buckets, Number(count), probabilities[i], bounds)
        quantiles[i] = clamp(value, low, high)
        if (quantiles[i] < quantiles[i - 1]) {
          quantiles[i] = quantiles[i - 1]
          corrections++
        }
      }
      densities[i - 1] = (probabilities[i] - probabilities[i - 1]) / (quantiles[i] - quantiles[i - 1])
      if (performance.now() - started >= 8) {
        await new Promise(resolve => setImmediate(resolve))
        started = performance.now()
      }
    }
  }
  return { __proto__: null, probabilities, quantiles, densities, count, bucketCount: buckets.length, corrections, dequantize }
}

export function qrde(state, options) {
  checkOptions(options)
  const { bins, probabilities, dequantize = 'hdr', cache = false } = options
  if (bins !== undefined && probabilities !== undefined) {
    throw failure(TypeError, 'ERR_INVALID_ARG_VALUE',
      'The argument \'options\' "bins" and "probabilities" are mutually exclusive. Received ' + inspect(options))
  }
  const points = boundaries(bins, probabilities)
  if (!['none', 'hdr', 'all'].includes(dequantize)) {
    invalid('options.dequantize', dequantize, "must be one of: 'none', 'hdr', 'all'")
  }
  if (typeof cache !== 'boolean') invalidArgumentType('options.cache', 'of type boolean', cache)
  return density(capture(state, cache), state.count, points, dequantize)
}
