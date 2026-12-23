// 原生 Node.js 24.24.0 导出。包含空数据、默认精度和两种不同的最低分辨率。
module.exports = function histograms(load) {
  const assert = load('node:assert/strict')
  const { importHistogram } = load('node:perf_hooks')
  const fixtures = [
    ['qwABAQECGwAf////////AwMEAAUbf/////////8GAAcACPs/8AAAAAAAAAkZsAAKgA==', 0, 0, 0],
    ['qwABAQECGwAf////////AwMEDAUBBhoAAYagBwAI+z/wAAAAAAAACRmwAAqYGAEBAQEBAQcBBwEYUwEBARkBowEZAeABGQj6ARkIAAEZCTgB', 12, 100031, 20015],
    ['qwABAQICGGQDAQQGBQEGGGQHAAj7P/AAAAAAAAAJGDAKigABAQIEAQMBGCEB', 6, 103, 17],
    ['qwABARgqAhsAAAACVAvkAAMFBAwFAQYaAAGGoAcACPs/8AAAAAAAAAkaABoAAAqOAAUDAg0BDwEYfQEZAdUBGQnEAQ==', 12, 100031, 20031],
  ]
  return fixtures.map(([data, count, max, p90]) => {
    const histogram = importHistogram(Buffer.from(data, 'base64'))
    assert.equal(histogram.count, count)
    assert.equal(histogram.max, max)
    assert.equal(histogram.percentile(90), p90)
    histogram.record(28)
    return Buffer.from(histogram.export()).toString('base64')
  })
}
