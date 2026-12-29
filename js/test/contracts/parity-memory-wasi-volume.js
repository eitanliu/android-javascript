const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { WASI } = require('node:wasi')

// 每个导入都由实际 WASM 函数转发，i32 指针和 i64 文件偏移按 preview1 调用约定传输。
function reactor() {
  const fields = Object.entries({
    fd_prestat_get: 'ii', fd_prestat_dir_name: 'iii', path_open: 'iiiiijjii', fd_close: 'i', fd_renumber: 'ii',
    fd_read: 'iiii', fd_write: 'iiii', fd_pread: 'iiiji', fd_pwrite: 'iiiji',
    fd_seek: 'ijii', fd_tell: 'ii', fd_fdstat_get: 'ii', fd_fdstat_set_rights: 'ijj',
    fd_filestat_get: 'ii', fd_filestat_set_size: 'ij', path_filestat_get: 'iiiii',
    path_create_directory: 'iii', fd_readdir: 'iiiji', path_rename: 'iiiiii',
    path_unlink_file: 'iii', path_remove_directory: 'iii',
    path_link: 'iiiiiii', path_symlink: 'iiiii', path_readlink: 'iiiiii',
    fd_allocate: 'ijj', fd_filestat_set_times: 'ijji', path_filestat_set_times: 'iiiijji',
  })
  const text = value => [value.length, ...Buffer.from(value)]
  function section(id, bytes) {
    const size = []
    let length = bytes.length
    do {
      size.push((length & 127) | (length > 127 ? 128 : 0))
      length >>>= 7
    } while (length)
    return [id, ...size, ...bytes]
  }
  const types = fields.flatMap(([, args]) => [96, args.length, ...[...args].map(arg => arg === 'i' ? 127 : 126), 1, 127])
  const imports = fields.flatMap(([name], index) => [...text('wasi_snapshot_preview1'), ...text(name), 0, index])
  const functions = fields.map((_, index) => index)
  const exports = fields.flatMap(([name], index) => [...text(name), 0, index + fields.length])
  const code = fields.flatMap(([, args], index) => {
    const body = [0, ...[...args].flatMap((_, arg) => [32, arg]), 16, index, 11]
    return [body.length, ...body]
  })
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [fields.length, ...types]),
    ...section(2, [fields.length, ...imports]),
    ...section(3, [fields.length, ...functions]),
    ...section(5, [1, 0, 1]),
    ...section(7, [fields.length + 1, ...text('memory'), 2, 0, ...exports]),
    ...section(10, [fields.length, ...code]),
  ])
}

const root = fs.mkdtempSync('wasi-files-')
try {
  const wasi = new WASI({ version: 'preview1', preopens: { '/work': path.resolve(root) } })
  const { instance } = await WebAssembly.instantiate(reactor(), wasi.getImportObject())
  wasi.initialize(instance)
  const api = instance.exports
  const view = new DataView(api.memory.buffer)
  const bytes = Buffer.from(api.memory.buffer)
  const u32 = address => view.getUint32(address, true)
  const u64 = address => view.getBigUint64(address, true)
  function vector(index, offset, size) {
    view.setUint32(32 + 8 * index, offset, true)
    view.setUint32(36 + 8 * index, size, true)
  }
  assert.equal(api.fd_prestat_get(3, 0), 0)
  assert.equal(u32(4), 5)
  assert.equal(api.fd_prestat_dir_name(3, 64, 5), 0)
  assert.equal(bytes.toString('utf8', 64, 69), '/work')
  assert.equal(api.fd_fdstat_get(3, 0), 0)
  assert.equal(bytes[0], 3)
  assert.equal(u64(8) & 8192n, 8192n)

  // 在预打开的目录中创建文件，两段向量合并写入后，定位读写不改变当前偏移。
  const filename = 'sample.bin'
  const length = bytes.write(filename, 80)
  const rights = 2n | 4n | 32n | 64n | 2097152n | 4194304n
  assert.equal(api.path_open(3, 0, 80, length, 1, rights, 0n, 0, 24), 0)
  const fd = u32(24)
  assert.equal(fd, 4)
  assert.equal(api.fd_fdstat_get(fd, 0), 0)
  assert.equal(bytes[0], 4)
  assert.equal(u64(8), rights)
  vector(0, 128, bytes.write('ab', 128))
  vector(1, 144, bytes.write('中文', 144))
  assert.equal(api.fd_write(fd, 32, 2, 48), 0)
  assert.equal(u32(48), 8)
  assert.equal(api.fd_tell(fd, 56), 0)
  assert.equal(u64(56), 8n)
  vector(0, 160, 6)
  assert.equal(api.fd_pread(fd, 32, 1, 2n, 48), 0)
  assert.equal(bytes.toString('utf8', 160, 166), '中文')
  vector(0, 176, bytes.write('AB', 176))
  assert.equal(api.fd_pwrite(fd, 32, 1, 0n, 48), 0)
  assert.equal(api.fd_tell(fd, 56), 0)
  assert.equal(u64(56), 8n)
  assert.equal(api.fd_seek(fd, 0n, 0, 56), 0)
  vector(0, 192, 2)
  vector(1, 208, 9)
  assert.equal(api.fd_read(fd, 32, 2, 48), 0)
  assert.equal(u32(48), 8)
  assert.equal(bytes.toString('utf8', 192, 194), 'AB')
  assert.equal(bytes.toString('utf8', 208, 214), '中文')
  assert.equal(api.path_filestat_get(3, 0, 80, length, 256), 0)
  assert.equal(u64(288), 8n)
  assert.equal(api.fd_filestat_set_size(fd, 2n), 0)
  assert.equal(api.fd_filestat_get(fd, 256), 0)
  assert.equal(u64(288), 2n)
  assert.equal(api.fd_fdstat_set_rights(fd, 2n, 0n), 0)
  assert.equal(api.fd_close(fd), 0)
  assert.equal(fs.readFileSync(path.join(root, filename), 'utf8'), 'AB')

  // dirent 的固定头占 24 字节，名称没有 NUL 终止符。排序依赖底层卷，续读使用它实际返回的游标。
  function entries(directory, cookie = 0n) {
    assert.equal(api.fd_readdir(directory, 512, 1024, cookie, 48), 0)
    const end = 512 + u32(48)
    const rows = []
    for (let offset = 512; offset < end;) {
      const next = u64(offset)
      const length = u32(offset + 16)
      const type = bytes[offset + 20]
      const name = bytes.toString('utf8', offset + 24, offset + 24 + length)
      assert.ok(next > cookie)
      assert.equal(Buffer.byteLength(name), length)
      rows.push({ next, type, name })
      offset += 24 + length
    }
    return rows
  }
  const folder = '子目录'
  const folderLength = bytes.write(folder, 192)
  assert.equal(api.path_create_directory(3, 192, folderLength), 0)
  const files = entries(3)
  assert.equal(files.length, 2)
  assert.equal(files.find(item => item.name === folder).type, 3)
  assert.equal(files.find(item => item.name === filename).type, 4)
  assert.deepEqual(entries(3, files[0].next), [files[1]])
  assert.deepEqual(entries(3, files[1].next), [])
  const actions = 16384n | 65536n | 131072n | 67108864n
  assert.equal(api.path_open(3, 0, 192, folderLength, 2, actions, 0n, 0, 24), 0)
  const directory = u32(24)
  assert.deepEqual(entries(directory), [])
  const moved = '改名.bin'
  const movedLength = bytes.write(moved, 224)
  assert.equal(api.path_rename(3, 80, length, directory, 224, movedLength), 0)
  assert.equal(fs.readFileSync(path.join(root, folder, moved), 'utf8'), 'AB')
  assert.deepEqual(entries(3).map(row => row.name), [folder])
  assert.deepEqual(entries(directory).map(row => [row.type, row.name]), [[4, moved]])
  // 缓冲区只容纳首个 UTF-8 字符时，仍报告完整名称的字节数。
  bytes.fill(0, 512, 576)
  assert.equal(api.fd_readdir(directory, 512, 27, 0n, 48), 0)
  assert.equal(u32(48), 27)
  assert.equal(u32(528), movedLength)
  assert.equal(bytes.toString('utf8', 536, 539), '改')
  assert.equal(api.path_unlink_file(directory, 224, movedLength), 0)
  assert.deepEqual(entries(directory), [])
  assert.equal(api.fd_close(directory), 0)
  const renamed = '完成'
  const renamedLength = bytes.write(renamed, 320)
  assert.equal(api.path_rename(3, 192, folderLength, 3, 320, renamedLength), 0)
  assert.deepEqual(entries(3).map(row => row.name), [renamed])
  assert.equal(api.path_remove_directory(3, 320, renamedLength), 0)
  assert.deepEqual(entries(3), [])

  // 不跟随时只查询链接本身的元数据，长度是链接内容的 UTF-8 字节数。
  const source = '数据.txt'
  const sourceLength = bytes.write(source, 80)
  const aliasLength = bytes.write('alias', 112)
  fs.writeFileSync(path.join(root, source), 'ABC')
  fs.symlinkSync(source, path.join(root, 'alias'))
  assert.equal(api.path_filestat_get(3, 0, 112, aliasLength, 256), 0)
  assert.equal(bytes[272], 7)
  assert.equal(u64(288), BigInt(sourceLength))
  const linkInode = u64(264)
  assert.equal(api.path_filestat_get(3, 1, 112, aliasLength, 256), 0)
  assert.equal(bytes[272], 4)
  assert.equal(u64(288), 3n)
  const inode = u64(264)
  assert.notEqual(inode, linkInode)
  assert.equal(api.path_unlink_file(3, 112, aliasLength), 0)

  // 锁定的 Darwin Node 对追加文件的定位写使用显式偏移，不影响后续普通写的追加行为。
  assert.equal(api.path_open(3, 0, 80, sourceLength, 0, rights, 0n, 1, 24), 0)
  const append = u32(24)
  vector(0, 128, bytes.write('X', 128))
  assert.equal(api.fd_pwrite(append, 32, 1, 0n, 48), 0)
  assert.equal(api.fd_tell(append, 56), 0)
  assert.equal(u64(56), 0n)
  assert.equal(fs.readFileSync(path.join(root, source), 'utf8'), 'XBC')
  vector(0, 128, bytes.write('Y', 128))
  assert.equal(api.fd_write(append, 32, 1, 48), 0)
  assert.equal(api.fd_tell(append, 56), 0)
  assert.equal(u64(56), 4n)
  assert.equal(fs.readFileSync(path.join(root, source), 'utf8'), 'XBCY')

  // 覆盖旧目标并删除新目标，即使再次使用同名路径，仍打开的两个 inode 都不能提前复用。
  const savedLength = bytes.write('saved', 112)
  assert.equal(api.path_open(3, 0, 112, savedLength, 1, rights, 0n, 0, 24), 0)
  const saved = u32(24)
  assert.equal(api.fd_filestat_get(saved, 256), 0)
  const prior = u64(264)
  assert.equal(api.path_rename(3, 80, sourceLength, 3, 112, savedLength), 0)
  assert.equal(api.fd_filestat_get(saved, 256), 0)
  assert.equal(u64(264), prior)
  assert.equal(u64(280), 0n)
  assert.equal(api.path_unlink_file(3, 112, savedLength), 0)
  assert.equal(api.fd_filestat_get(append, 256), 0)
  assert.equal(u64(264), inode)
  assert.equal(u64(280), 0n)
  assert.equal(api.path_open(3, 0, 112, savedLength, 1, rights, 0n, 0, 24), 0)
  const replacement = u32(24)
  assert.equal(api.fd_filestat_get(replacement, 256), 0)
  assert.notEqual(u64(264), inode)
  assert.notEqual(u64(264), prior)
  assert.equal(api.fd_renumber(append, saved), 0)
  assert.equal(api.fd_filestat_get(saved, 256), 0)
  assert.equal(u64(264), inode)
  vector(0, 128, 4)
  assert.equal(api.fd_pread(saved, 32, 1, 0n, 48), 0)
  assert.equal(bytes.toString('utf8', 128, 132), 'XBCY')
  assert.equal(api.fd_close(saved), 0)
  assert.equal(api.fd_close(replacement), 0)
  assert.equal(api.path_unlink_file(3, 112, savedLength), 0)

  // 软链接保留原始 UTF-8 内容，读出的长度不计末尾 NUL。硬链接与源共享数据和元信息。
  fs.writeFileSync(path.join(root, source), 'abc')
  const softLength = bytes.write('soft', 112)
  const hardLength = bytes.write('hard', 144)
  assert.equal(api.path_symlink(80, sourceLength, 3, 112, softLength), 0)
  assert.equal(fs.readlinkSync(path.join(root, 'soft')), source)
  bytes.fill(42, 160, 192)
  assert.equal(api.path_readlink(3, 112, softLength, 160, sourceLength + 1, 48), 0)
  assert.equal(u32(48), sourceLength)
  assert.equal(bytes.toString('utf8', 160, 160 + sourceLength), source)
  assert.equal(bytes[160 + sourceLength], 0)
  assert.equal(bytes[161 + sourceLength], 42)
  assert.equal(api.path_link(3, 1, 112, softLength, 3, 144, hardLength), 0)
  assert.equal(api.path_open(3, 0, 144, hardLength, 0, rights | 256n | 8388608n, 0n, 0, 24), 0)
  const linked = u32(24)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  const linkedInode = u64(264)
  assert.equal(u64(280), 2n)
  assert.equal(api.path_filestat_get(3, 0, 80, sourceLength, 256), 0)
  assert.equal(u64(264), linkedInode)

  // 已分配范围不会缩短文件，扩大时补零且保留当前偏移。
  assert.equal(api.fd_seek(linked, 2n, 0, 56), 0)
  assert.equal(api.fd_allocate(linked, 0n, 1n), 0)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  assert.equal(u64(288), 3n)
  assert.equal(api.fd_allocate(linked, 4n, 3n), 0)
  assert.equal(api.fd_tell(linked, 56), 0)
  assert.equal(u64(56), 2n)
  assert.deepEqual([...fs.readFileSync(path.join(root, source))], [97, 98, 99, 0, 0, 0, 0])

  // 精确检查整秒转换、单独更新时间和跟随标志。设置链接本身的时间不影响目标。
  const access = 1234567890123456789n
  const change = 1357902468024680246n
  assert.equal(api.fd_filestat_set_times(linked, access, change, 5), 0)
  assert.equal(api.path_filestat_get(3, 0, 80, sourceLength, 256), 0)
  assert.equal(u64(296), 1234567890000000000n)
  assert.equal(u64(304), 1357902468000000000n)
  assert.equal(api.path_filestat_set_times(3, 0, 112, softLength, change, access, 5), 0)
  assert.equal(api.path_filestat_get(3, 0, 112, softLength, 256), 0)
  assert.equal(u64(304), 1234567890000000000n)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  assert.equal(u64(304), 1357902468000000000n)
  assert.equal(api.path_filestat_set_times(3, 1, 112, softLength, 0n, access, 4), 0)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  assert.equal(u64(296), 1234567890000000000n)
  assert.equal(u64(304), 1234567890000000000n)
  assert.equal(fs.statSync(path.join(root, source)).mtimeMs, 1234567890000)
  const before = Math.floor(Date.now() / 1000)
  assert.equal(api.fd_filestat_set_times(linked, 0n, 0n, 10), 0)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  assert.ok(u64(296) / 1000000000n >= BigInt(before))
  assert.ok(u64(304) / 1000000000n <= BigInt(Math.floor(Date.now() / 1000)))
  assert.equal(api.path_unlink_file(3, 80, sourceLength), 0)
  assert.equal(api.fd_filestat_get(linked, 256), 0)
  assert.equal(u64(280), 1n)
  assert.equal(api.fd_close(linked), 0)
  assert.equal(api.path_unlink_file(3, 112, softLength), 0)
  assert.equal(api.path_unlink_file(3, 144, hardLength), 0)
  assert.deepEqual(fs.readdirSync(root), [])
  assert.equal(api.fd_close(3), 0)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
'ok'
