const assert = require('node:assert/strict')
const fs = require('node:fs')
const { once } = require('node:events')
const { finished } = require('node:stream/promises')
const { buffer } = require('node:stream/consumers')
const io = fs.promises
await io.mkdir('dir/sub', { recursive: true })
const file = 'dir/sub/item.txt'
const bytes = Buffer.alloc(150000, 97)
const writer = fs.createWriteStream(file, { flush: true, highWaterMark: 1024 })
assert.equal(writer.pending, true)
assert.equal(writer.autoClose, true)
const states = []
writer.once('open', fd => states.push(['open', fd === writer.fd]))
writer.once('ready', () => states.push(['ready', writer.pending]))
writer.once('finish', () => states.push(['finish', writer.bytesWritten]))
const closed = once(writer, 'close')
assert.equal(writer.write(bytes), false)
writer.destroySoon()
await closed
assert.deepStrictEqual(states, [['open', true], ['ready', false], ['finish', bytes.length]])
assert.equal(writer.fd, null)
const reader = fs.createReadStream(file, { start: 4000, end: 110000, highWaterMark: 1024 })
let chunks = 0
reader.on('data', () => chunks++)
await finished(reader)
assert.equal(reader.bytesRead, 106001)
assert.ok(chunks >= 100)
const opened = await io.open(file, 'r+')
try {
  const stream = opened.createWriteStream({ start: 2, autoClose: false })
  assert.equal(stream.pending, false)
  assert.equal(stream.fd, opened.fd)
  stream.end('XYZ')
  await finished(stream)
  assert.equal(stream.bytesWritten, 3)
  assert.equal((await opened.stat()).size, bytes.length)
  const input = opened.createReadStream({ start: 1, end: 5, autoClose: false })
  assert.equal((await buffer(input)).toString(), 'aXYZa')
  assert.equal(input.bytesRead, 5)
  assert.equal(input.fd, opened.fd)
  const readsClosed = once(input, 'close')
  const writesClosed = once(stream, 'close')
  stream.destroy()
  input.destroy()
  await Promise.all([readsClosed, writesClosed])
} finally {
  await opened.close()
}
const manual = fs.createReadStream(file, { autoClose: false })
await once(manual, 'ready')
await new Promise(resolve => manual.close(resolve))
assert.equal(manual.fd, null)
assert.throws(() => fs.createReadStream(file, { start: -1 }), { code: 'ERR_OUT_OF_RANGE' })
const entries = await io.readdir('dir', { recursive: true, withFileTypes: true })
assert.deepStrictEqual(entries.map(entry => [entry.name, entry.parentPath, entry.isDirectory()]),
  [['sub', 'dir', true], ['item.txt', 'dir/sub', false]])
assert.deepStrictEqual(await io.readdir('dir', { recursive: true }), ['sub', 'sub/item.txt'])
for (const item of [entries[1], await io.stat(file), await io.stat(file, { bigint: true })]) {
  assert.equal(item.isFile(), true)
  assert.equal(item.isFIFO(), false)
  assert.equal(item.isSocket(), false)
  assert.equal(item.isBlockDevice(), false)
  assert.equal(item.isCharacterDevice(), false)
}
const dir = await io.opendir('dir', { recursive: true })
assert.equal(dir.path, 'dir')
const names = []
for await (const item of dir) names.push(item.name)
assert.deepStrictEqual(names, ['sub', 'item.txt'])
await assert.rejects(dir.read(), { code: 'ERR_DIR_CLOSED' })
const manualDir = fs.opendirSync('dir')
const first = manualDir.readSync()
manualDir.readSyncRecursive(first)
assert.equal(manualDir.readSync().name, 'item.txt')
assert.equal(manualDir.readSync(), null)
manualDir.closeSync()
await io.mkdir('dir/early')
await io.writeFile('dir/early/first', '1')
await io.mkdir('dir/sub/inner')
await io.writeFile('dir/sub/inner/child', '2')
const order = ['early', 'sub', 'early/first', 'sub/inner', 'sub/item.txt', 'sub/inner/child']
const options = { recursive: true }
assert.deepStrictEqual(fs.readdirSync('dir', options), order)
const callbackOrder = await new Promise((resolve, reject) => {
  fs.readdir('dir', options, (error, entries) => error ? reject(error) : resolve(entries))
})
assert.deepStrictEqual(callbackOrder, order)
assert.deepStrictEqual(await io.readdir('dir', options),
  ['early', 'sub', 'sub/inner', 'sub/item.txt', 'sub/inner/child', 'early/first'])
const dotted = fs.readdirSync('./dir', { withFileTypes: true, recursive: true })
assert.equal(dotted[0].parentPath, './dir')
assert.equal(dotted.at(-1).parentPath, 'dir/sub/inner')
const stats = fs.statSync(file)
for (const key of ['atime', 'mtime', 'birthtime', 'ctime']) {
  assert.ok(stats[key] instanceof Date)
  assert.equal(stats[key], stats[key])
  assert.equal(stats[key].getTime(), Math.round(stats[key + 'Ms']))
}
for (const Class of [fs.ReadStream, fs.FileReadStream, fs.WriteStream, fs.FileWriteStream]) {
  assert.equal(typeof Class.toWeb, 'function')
  assert.equal(typeof Class.fromWeb, 'function')
  assert.equal(typeof Class.prototype.close, 'function')
}
const text = '首行\r\n\r\nnext\r尾行\n末尾'
await io.writeFile('lines', text)
const linesFile = await io.open('lines', 'r')
const identifier = linesFile.getAsyncId()
assert.ok(Number.isSafeInteger(identifier) && identifier > 0)
const lines = linesFile.readLines({ highWaterMark: 1, autoClose: false })
const seen = []
const iterated = []
lines.on('line', line => seen.push(line))
for await (const line of lines) iterated.push(line)
assert.deepStrictEqual(seen, ['首行', '', 'next', '尾行', '末尾'])
assert.deepStrictEqual(iterated, seen)
assert.ok(lines.closed)
assert.ok(linesFile.fd >= 0)
await linesFile.close()
assert.equal(linesFile.getAsyncId(), identifier)
assert.throws(() => linesFile.readLines(), { code: 'ERR_OUT_OF_RANGE' })
assert.throws(() => linesFile.readableWebStream(), { code: 'ERR_INVALID_STATE' })
const source = await io.open('lines', 'r')
const web = source.readableWebStream()
assert.throws(() => source.readableWebStream(), { code: 'ERR_INVALID_STATE' })
const byob = web.getReader({ mode: 'byob' })
const chunksRead = []
while (true) {
  const result = await byob.read(new Uint8Array(5))
  if (result.done) break
  chunksRead.push(Buffer.from(result.value))
}
assert.equal(Buffer.concat(chunksRead).toString(), text)
assert.ok(source.fd >= 0)
assert.throws(() => source.readableWebStream(), { code: 'ERR_INVALID_STATE' })
await source.close()
const automatic = await io.open('lines', 'r')
const managed = automatic.readableWebStream({ autoClose: true }).getReader()
assert.equal((await managed.read()).done, false)
await managed.cancel()
assert.equal(automatic.fd, -1)
'ok'
