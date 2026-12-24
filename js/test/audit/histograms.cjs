// 原生 Node.js 24.24.0 导出。覆盖空数据、精度、64 位值与计数、加权状态和带偏移的计数桶。
module.exports = function histograms(load) {
  const assert = load('node:assert/strict')
  const { importHistogram } = load('node:perf_hooks')
  const fixtures = [
    ['qwABAQECGwAf////////AwMEAAUbf/////////8GAAcACPs/8AAAAAAAAAkZsAAKgA==', 0, 0, 0],
    ['qwABAQECGwAf////////AwMEDAUBBhoAAYagBwAI+z/wAAAAAAAACRmwAAqYGAEBAQEBAQcBBwEYUwEBARkBowEZAeABGQj6ARkIAAEZCTgB', 12, 100031, 20015],
    ['qwABAQICGGQDAQQGBQEGGGQHAAj7P/AAAAAAAAAJGDAKigABAQIEAQMBGCEB', 6, 103, 17],
    ['qwABARgqAhsAAAACVAvkAAMFBAwFAQYaAAGGoAcACPs/8AAAAAAAAAkaABoAAAqOAAUDAg0BDwEYfQEZAdUBGQnEAQ==', 12, 100031, 20031],
    ['qwABAQECG3//////////AwMEAgUbACAAAAAAAAMGGxAAAAAAAAAHBwAI+z/wAAAAAAAACRnYAAqEGbAAARkcAAE=', 2, 1154047404513689600, 1154047404513689600],
    ['rAABAQECGwAf////////AwMEBAUFBhQHAAj7P/AAAAAAAAAJGbAACogFAQUBBQEFAQulAPs/0r7DMwGIZgH7QChktb/0W/gC+0BDPXvAE2a3A/s/3////////wQK', 4, 20, 20],
    ['qwABAQQCGGQDAQQHBQEGGFgHAQj7P+AAAAAAAAAJGCAKigACAQICAQ0BBgE=', 7, 91, 71],
    ['qwABAQECGwAf////////AwMEGwAgAAAAAAABBQcGBwcACPs/8AAAAAAAAAkZsAAKggcbACAAAAAAAAE=', 9007199254740992, 7, 7],
  ]
  return fixtures.map(([data, count, max, p90]) => {
    const histogram = importHistogram(Buffer.from(data, 'base64'))
    assert.equal(histogram.count, count)
    assert.equal(histogram.max, max)
    assert.equal(histogram.percentile(90), p90)
    if (count === 2) assert.equal(histogram.maxBigInt, 1154047404513689599n)
    if (count === 4) assert.ok(Math.abs(histogram.ewmaMean - 12.196699141100893) < 1e-12)
    if (count === 7) assert.equal(histogram.mean, 30.571428571428573)
    if (count > Number.MAX_SAFE_INTEGER) assert.equal(histogram.countBigInt, 9007199254740993n)
    histogram.record(28)
    return Buffer.from(histogram.export()).toString('base64')
  })
}
