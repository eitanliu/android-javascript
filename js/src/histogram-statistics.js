import { inspect } from 'node-inspect-extracted'
import { invalidArgumentType, failure } from './platform-operations'

// 积分只需要正形状参数。先用 Γ(x+1) = x Γ(x) 平移，再在对数域应用 Stirling 展开。
function correction(x) {
  const y = 1 / (x * x)
  return (1 / 12 + y * (-1 / 360 + y * (1 / 1260 + y * (-1 / 1680 + y * (1 / 1188 - y * 691 / 360360))))) / x
}

function logGamma(x) {
  let offset = 0
  while (x < 10) {
    offset -= Math.log(x)
    x++
  }
  return (x - 0.5) * Math.log(x) - x + 0.5 * Math.log(2 * Math.PI) + correction(x) + offset
}

// 标准正态分布的单侧尾概率。中心附近积分密度级数，远端用 Mills 比的连分式避免 1 - CDF 消去。
function normalTail(z) {
  const density = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI)
  if (z >= 1.5) {
    let ratio = 0
    for (let k = 200; k > 0; k--) ratio = k / (z + ratio)
    return density / (z + ratio)
  }
  let term = z
  let area = term
  for (let k = 3; term > Number.EPSILON; k += 2) {
    term *= z * z / k
    area += term
  }
  return 0.5 - density * area
}

function betaFraction(a, b, x) {
  const safe = n => Math.abs(n) < 1e-30 ? 1e-30 : n
  let c = 1
  let d = 1 / safe(1 - (a + b) * x / (a + 1))
  let f = d
  function step(coefficient) {
    d = 1 / safe(1 + coefficient * d)
    c = safe(1 + coefficient / c)
    f *= c * d
    return c * d
  }
  for (let i = 1; i <= 200; i++) {
    const k = a + 2 * i
    step(i * (b - i) * x / ((k - 1) * k))
    const factor = step(-(a + i) * (a + b + i) * x / (k * (k + 1)))
    if (Math.abs(factor - 1) <= 3e-12) break
  }
  return f
}

export const clamp = (x, low, high) => Math.max(low, Math.min(x, high))

// 返回正则化不完全 Beta 函数及 x(1-x) 倍的密度，以供去量化区间的一阶矩计算。
export function betaDistribution(a, b, quantile = false) {
  const n = a + b
  const mean = a / n
  const split = (a + 1) / (n + 2)
  const concentrated = quantile && a * b / n >= 25000
  const spread = Math.sqrt(mean * (1 - mean) / (n + 1))
  const centered = quantile && a >= 8 && b >= 8
  const norm = centered
    ? 0.5 * Math.log(n * mean * (1 - mean) / (2 * Math.PI)) + correction(n) - correction(a) - correction(b)
    : logGamma(n) - logGamma(a) - logGamma(b)

  function evaluate(x) {
    if (x <= 0 || x >= 1) return { mass: x <= 0 ? 0 : 1, front: 0 }
    // 高度集中的 Beta 分布在中心区域用偏度、超额峰度修正正态近似。
    if (concentrated) {
      const z = (x - mean) / spread
      const tail = normalTail(Math.abs(z))
      const mass = z > 0 ? 1 - tail : tail
      if (Math.abs(z) >= 8) return { mass, front: 0 }
      const skew = 2 * (b - a) * Math.sqrt(n + 1) / ((n + 2) * Math.sqrt(a * b))
      const kurt = 6 * ((a - b) ** 2 * (n + 1) - a * b * (n + 2)) / (a * b * (n + 2) * (n + 3))
      const pdf = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI)
      const h = [1, z]
      for (let i = 1; i < 6; i++) h.push(z * h[i] - i * h[i - 1])
      const adjust = i => skew / 6 * h[i] + kurt / 24 * h[i + 1] + skew ** 2 / 72 * h[i + 3]
      return {
        mass: clamp(mass - pdf * adjust(2), 0, 1),
        front: x * (1 - x) * pdf / spread * Math.max(0, 1 + adjust(3)),
      }
    }
    const front = Math.exp(centered
      ? a * Math.log1p((x - mean) / mean) + b * Math.log1p((mean - x) / (1 - mean)) + norm
      : norm + a * Math.log(x) + b * Math.log(1 - x))
    const mass = x < split
      ? front * betaFraction(a, b, x) / a
      : 1 - front * betaFraction(b, a, 1 - x) / b
    return { mass, front }
  }
  return { evaluate, split }
}

function studentProbability(t, df) {
  const square = t * t
  return square < df
    ? 1 - betaDistribution(0.5, df / 2).evaluate(square / (df + square)).mass
    : betaDistribution(df / 2, 0.5).evaluate(df / (df + square)).mass
}

function margin(confidence, df, standardError) {
  if (!standardError) return 0
  const probability = 1 - confidence
  let low = 0
  let high = 1
  while (studentProbability(high, df) > probability) high *= 2
  for (let i = 0; i < 100; i++) {
    const middle = (low + high) / 2
    if (middle === high || middle === low) break
    if (studentProbability(middle, df) > probability) low = middle
    else high = middle
  }
  return standardError * ((low + high) / 2)
}

export function checkOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalidArgumentType('options', 'of type object', options)
}

export function checkConfidence(options) {
  checkOptions(options)
  const { confidence = 0.95 } = options
  if (typeof confidence !== 'number') invalidArgumentType('options.confidence', 'of type number', confidence)
  if (!(confidence > 0 && confidence < 1)) {
    throw failure(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "options.confidence" is out of range. It must be > 0 && < 1. Received ' + inspect(confidence))
  }
  return confidence
}

export function meanInterval(mean, count, variance, confidence) {
  const radius = count < 2 ? NaN : margin(confidence, count - 1, Math.sqrt(variance / count))
  return { __proto__: null, mean, lower: mean - radius, upper: mean + radius }
}

export function welch(left, right, confidence) {
  const result = {
    __proto__: null, tStatistic: 0, degreesOfFreedom: 0, pValue: 1,
    confidenceInterval: { __proto__: null, lower: 0, upper: 0 },
  }
  if (left.count < 2 || right.count < 2) return result
  const a = left.variance / left.count
  const b = right.variance / right.count
  if (a + b === 0) return result
  const delta = left.mean - right.mean
  const error = Math.sqrt(a + b)
  const df = (a + b) ** 2 / (a ** 2 / (left.count - 1) + b ** 2 / (right.count - 1))
  const radius = margin(confidence, df, error)
  result.tStatistic = delta / error
  result.degreesOfFreedom = df
  result.pValue = studentProbability(result.tStatistic, df)
  result.confidenceInterval.lower = delta - radius
  result.confidenceInterval.upper = delta + radius
  return result
}

// 以离散秩的二项分布计算置信区间。大计数只在累积分布求值时转成浮点数。
export function percentileRanks(count, percentile, confidence) {
  const probability = 1 - percentile / 100
  const tail = (1 - confidence) / 2
  function rank(lower) {
    let lo = 0n
    let hi = count
    while (lo < hi) {
      const middle = (lo + hi + (lower ? 1n : 0n)) / 2n
      const mass = middle === 0n ? 0 :
        betaDistribution(Number(count - middle + 1n), Number(middle)).evaluate(probability).mass
      if (lower) {
        if (mass <= tail) lo = middle
        else hi = middle - 1n
      } else if (mass >= 1 - tail) hi = middle
      else lo = middle + 1n
    }
    return Number(lo) / Number(count) * 100
  }
  return [rank(true), rank(false)]
}

// 以 HDR 物理桶的下标对齐，与锁定版 Node 保持相同的跨精度比较方式。相等的样本各得半分。
export function ranks(first, second, n, m) {
  let x = 0
  let y = 0
  let wins = 0
  let ties = 0
  let correction = 0
  let distance = 0
  if (n && m) {
    const right = new Map(second)
    const left = new Map(first)
    const keys = new Set([...left.keys(), ...right.keys()])
    for (const key of [...keys].sort((a, b) => a - b)) {
      const a = Number(left.get(key) ?? 0)
      const b = Number(right.get(key) ?? 0)
      wins += a * y
      ties += a * b
      correction += (a + b) ** 3 - (a + b)
      x += a
      y += b
      distance = Math.max(distance, Math.abs(x / n - y / m))
    }
  }
  const total = n + m
  const uStatistic = wins + ties / 2
  const variance = n * m / 12 * (total + 1 - correction / (total * (total - 1)))
  const zScore = variance > 0 ? (uStatistic - n * m / 2) / Math.sqrt(variance) : 0
  return {
    distance, cliffs: n && m ? (wins - (n * m - wins - ties)) / (n * m) : 0,
    mannWhitney: { __proto__: null, uStatistic, zScore, pValue: 2 * normalTail(Math.abs(zScore)) },
  }
}
