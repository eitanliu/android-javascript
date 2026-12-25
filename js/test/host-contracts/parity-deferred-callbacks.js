const assert = require('node:assert/strict')
const fs = require('node:fs')
const file = 'deferred.txt'
fs.writeFileSync(file, '1')

// 注册只保存回调，取出后才读文件。方法、参数、词法变量及 getter 的调用次数均须保留。
const jobs = []
function add(run) {
  jobs.push({ offset: 2, run })
}
let executions = 0
add(function (increase) {
  executions++
  const value = Number(fs.readFileSync(file, 'utf8'))
  return value + increase + this.offset
})
fs.writeFileSync(file, '39')
const job = jobs[0]
assert.equal(await Promise.race([job.run(1)]), 42)
assert.equal(executions, 1)
let lookups = 0
const reader = {
  offset: 3,
  get run() {
    lookups++
    return job.run
  },
}
assert.equal(await reader.run(2), 44)
assert.equal(lookups, 1)
assert.equal(await job.run.call(reader, 3), 45)
assert.equal(await job.run.apply(reader, [4]), 46)
assert.equal(await Reflect.apply(job.run, reader, [5]), 47)
assert.equal(executions, 5)
const missing = null
assert.equal(await missing?.nested.run(), undefined)
assert.equal(await missing?.run(), undefined)
const readers = [fs.readFileSync]
assert.equal((await readers[0](file)).toString(), '39')
assert.equal((await Promise.resolve(file).then(fs.readFileSync)).toString(), '39')

// 同一个函数由同步和可等待的调用方共用，普通分支不能返回 Promise。
const read = function (now) {
  return now ? this.base + fs.readFileSync(file, 'utf8') : 'later'
}
const later = read.bind({ base: '#' })
assert.equal(read.name, 'read')
assert.equal(later(false), 'later')
assert.equal(await later(true), '#39')
const table = { getValue() { return fs.readFileSync(file, 'utf8') } }
assert.equal(await table.getValue(), '39')
const queue = [upper, () => prefix()]
assert.deepEqual(await Promise.all(queue.map(fn => fn())), ['X39', 'x39'])
function prefix() {
  return 'x' + fs.readFileSync(file, 'utf8')
}
function upper() {
  return prefix().toUpperCase()
}

// Promise 链和清理队列按原顺序运行，失败从实际读取处抛出，不重放已经完成的写入。
const cleanup = []
function after(fn) {
  cleanup.push(fn)
}
after(() => fs.appendFileSync(file, '!'))
const answer = await Promise.resolve('a')
  .then(text => text + fs.readFileSync(file, 'utf8'))
  .then(text => { fs.appendFileSync(file, text); return text })
  .finally(() => fs.appendFileSync(file, '.'))
assert.equal(answer, 'a39')
for (const done of cleanup) await done()
assert.equal(await fs.promises.readFile(file, 'utf8'), '39a39.!')
let attempts = 0
add(() => {
  attempts++
  fs.appendFileSync(file, '?')
  return fs.readFileSync('missing', 'utf8')
})
try {
  await jobs[1].run()
  assert.fail('Expected a missing file')
} catch (error) {
  assert.equal(error.code, 'ENOENT')
}
assert.equal(attempts, 1)
assert.equal(fs.readFileSync(file, 'utf8'), '39a39.!?')
'ok'
