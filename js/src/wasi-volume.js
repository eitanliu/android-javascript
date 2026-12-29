import { File, FsEvent } from '@jsonjoy.com/fs-core'

// 只有建立会话私有内存卷时才能注册。WASI 从不接受宿主文件描述符或从 require('fs') 查找操作。
let store
export function bindWasiVolume(volume) {
  store = volume
}

const ACCESS = 2
const BADF = 8
const EXIST = 20
const ILSEQ = 25
const INVAL = 28
const ISDIR = 31
const LOOP = 32
const NOBUFS = 42
const NOENT = 44
const NOMEM = 48
const NOTDIR = 54
const NOTEMPTY = 55
const OVERFLOW = 61
const PERM = 63
const NOTCAPABLE = 76
const LOOKUP_FOLLOW = 1
const CREATE = 1
const DIRECTORY = 2
const EXCLUSIVE = 4
const TRUNCATE = 8
const APPEND = 1
const READ = 2n
const SEEK = 4n
const SET_FLAGS = 8n
const TELL = 32n
const WRITE = 64n
const ALLOCATE = 256n
const CREATE_DIRECTORY = 512n
const CREATE_FILE = 1024n
const LINK_SOURCE = 2048n
const LINK_TARGET = 4096n
const OPEN = 8192n
const READ_DIRECTORY = 16384n
const READ_LINK = 32768n
const RENAME_SOURCE = 65536n
const RENAME_TARGET = 131072n
const PATH_STAT = 262144n
const PATH_SIZE = 524288n
const PATH_TIMES = 1048576n
const STAT = 2097152n
const SET_SIZE = 4194304n
const SET_TIMES = 8388608n
const SYMLINK = 16777216n
const REMOVE_DIRECTORY = 33554432n
const UNLINK_FILE = 67108864n
const fileRights = READ | WRITE | SEEK | TELL | SET_FLAGS | STAT | SET_SIZE | SET_TIMES | ALLOCATE
const directoryRights = OPEN | CREATE_FILE | STAT | SET_TIMES | PATH_STAT | PATH_SIZE | PATH_TIMES |
  CREATE_DIRECTORY | READ_DIRECTORY | RENAME_SOURCE | RENAME_TARGET | REMOVE_DIRECTORY | UNLINK_FILE |
  LINK_SOURCE | LINK_TARGET | READ_LINK | SYMLINK
const supported = directoryRights | fileRights
const directory = 3
const regular = 4
const symlink = 7
let decoder

function fileType(node) {
  return node.isDirectory() ? directory : node.isSymlink() ? symlink : regular
}

// memfs 删除最后一个链接时会立即回收 inode，不检查打开的 File。
// 多个 WASI 实例可能在同一内存卷上打开同一节点，按节点身份等待最后一个描述符关闭。
const references = new WeakMap()
const collected = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(release) : undefined

function attach(fds, id, entry) {
  const node = entry.link.getNode()
  // 使用客户描述符表，不把它注册为 node:fs 的描述符。追加模式只在顺序写入时生效。
  entry.file = new File(entry.link, node, 0, id)
  references.set(node, (references.get(node) ?? 0) + 1)
  collected?.register(entry.file, node, entry.file)
  fds.set(id, entry)
}

function release(node) {
  const count = references.get(node) - 1
  if (count) references.set(node, count)
  else {
    references.delete(node)
    if (!node.nlink && store.inodes[node.ino] === node) store.deleteNode(node)
  }
}

export function closeDescriptor(fds, fd) {
  const entry = fds.get(fd)
  if (!entry) return BADF
  fds.delete(fd)
  if (entry.file) {
    collected?.unregister(entry.file)
    release(entry.file.node)
  }
  return 0
}

function guestPath(memory, start, length) {
  memory.check(start, length)
  let value
  try {
    decoder ??= new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    value = decoder.decode(memory.bytes.subarray(start, start + length))
  } catch {
    throw ILSEQ
  }
  if (!value.length) throw NOENT
  if (value.includes('\0')) throw INVAL
  if (value.startsWith('/')) throw NOTCAPABLE
  return value
}

function requireRight(entry, rights) {
  if (!entry) throw BADF
  if ((entry.rights & rights) !== rights) throw NOTCAPABLE
}

// 按目录项身份遍历，不拼接后重新查找绝对路径。子目录描述符不能退到自己的父目录。
// 目录被外部重命名或替换后，旧的授权链失效；相对符号链接也需要逐层检查。
function checkDirectory(entry) {
  if (entry.type !== directory) throw NOTDIR
  for (const { parent, key, link } of entry.chain) {
    if (parent.children.get(key) !== link || link.parent !== parent) throw NOTCAPABLE
  }
}

function resolve(entry, name, { follow, create, noLinks, metadata }) {
  checkDirectory(entry)
  const chain = entry.chain.slice()
  const boundary = chain.length
  const pending = name.split('/').reverse()
  const visited = new Set()
  let link = entry.link
  while (pending.length) {
    const key = pending.pop()
    const parent = link
    const node = parent.getNode()
    if (!node.isDirectory()) throw NOTDIR
    if (!node.canExecute()) throw ACCESS
    if (!key || key === '.') continue
    if (key === '..') {
      if (chain.length === boundary) throw NOTCAPABLE
      link = chain.pop().parent
      continue
    }
    link = parent.getChild(key)
    if (!link) {
      if (!create || pending.length) throw NOENT
      if (!node.canWrite()) throw ACCESS
      link = store.createLink(parent, key, false, 0o666)
      store.emit(new FsEvent(0, link.steps, link.getNode(), link))
    } else if (create === 'exclusive' && !pending.length) throw EXIST
    else if (link.getNode().isSymlink()) {
      if (noLinks) throw NOTCAPABLE
      if (!pending.length && !follow) {
        if (metadata) return { link, chain }
        throw LOOP
      }
      if (visited.has(link)) throw LOOP
      visited.add(link)
      const target = link.getNode().symlink
      if (target.startsWith('/')) throw NOTCAPABLE
      pending.push(...target.split('/').reverse())
      link = parent
      continue
    }
    chain.push({ parent, key, link })
  }
  return { link, chain }
}

// 增删改名操作只解析父目录。最后一项如果是符号链接，操作链接本身，绝不重新解析其指向。
function directoryEntry(entry, name) {
  const keys = name.split('/')
  while (keys.at(-1) === '') keys.pop()
  const key = keys.pop()
  if (!key || key === '..') throw NOTCAPABLE
  if (key === '.') throw INVAL
  const { link: parent, chain } = resolve(entry, keys.join('/'), { follow: true })
  const node = parent.getNode()
  if (!node.isDirectory()) throw NOTDIR
  if (!node.canExecute() || !node.canWrite()) throw ACCESS
  const link = parent.getChild(key)
  const trailing = name.endsWith('/')
  if (trailing && link && !link.getNode().isDirectory()) throw NOTDIR
  return { parent, key, link, trailing, chain }
}

// 即使目标尚未创建，也不能从链接文本中的上级目录跳出授权范围。
function checkLinkText(value, depth) {
  if (value.startsWith('/')) throw NOTCAPABLE
  for (const key of value.split('/')) {
    if (!key || key === '.') continue
    if (key === '..') {
      if (!depth) throw NOTCAPABLE
      depth--
    } else depth++
  }
}

function addLink({ parent, key, link, trailing }, node, text) {
  if (link) return EXIST
  if (trailing) return NOENT
  if (node) node.nlink++
  const created = parent.createChild(key, node)
  if (!node) created.getNode().makeSymlink(text)
  store.emit(new FsEvent(0, created.steps, created.getNode(), created))
  return 0
}

function remove(link) {
  const node = link.getNode()
  store.deleteLink(link)
  node.nlink = node.isDirectory() ? 0 : node.nlink - 1
  if (!node.nlink && !references.has(node)) store.deleteNode(node)
  store.emit(new FsEvent(1, link.steps, node, link))
}

function rename(source, destination) {
  const { link } = source
  const { parent, key, link: prior } = destination
  if (!link) return NOENT
  const node = link.getNode()
  if (prior?.getNode() === node) return 0
  if (node.isDirectory()) {
    // 目录不能移入自身或其后代；先完成所有校验，再修改两端目录项。
    if (destination.chain.some(item => item.link === link)) return INVAL
    if (prior && !prior.getNode().isDirectory()) return NOTDIR
    if (prior?.length) return NOTEMPTY
  } else {
    if (destination.trailing) return NOTDIR
    if (prior?.getNode().isDirectory()) return ISDIR
  }
  if (prior) remove(prior)
  const oldSteps = link.steps
  source.parent.deleteChild(link)
  link.name = key
  link.steps = [...parent.steps, key]
  parent.setChild(key, link)
  store.emit(new FsEvent(4, link.steps, node, link, oldSteps))
  return 0
}

function readDirectory(memory, entry, address, capacity, cookie, result) {
  memory.check(address, capacity)
  memory.check(result, 4)
  requireRight(entry, READ_DIRECTORY)
  checkDirectory(entry)
  const node = entry.link.getNode()
  if (!node.canRead()) return ACCESS
  let used = 0
  let next = 0n
  const start = BigInt.asUintN(64, cookie)
  for (const [name, child] of entry.link.children) {
    if (!child || name === '.' || name === '..') continue
    if (next++ < start) continue
    // libuv 的游标从 1 开始。头不足 24 字节时不写半个结构；名字可以只写能容纳的前缀。
    if (capacity - used < 24) {
      used = capacity
      break
    }
    const pointer = address + used
    const bytes = Buffer.from(name)
    memory.view.setBigUint64(pointer, next, true)
    memory.view.setBigUint64(pointer + 8, 0n, true)
    memory.view.setUint32(pointer + 16, bytes.length, true)
    memory.view.setUint8(pointer + 20, fileType(child.getNode()))
    used += 24
    const length = Math.min(bytes.length, capacity - used)
    memory.bytes.set(bytes.subarray(0, length), address + used)
    used += length
    if (used === capacity) break
  }
  memory.view.setUint32(result, used, true)
  return 0
}

export function preopenDirectories(fds, preopens, initError) {
  for (const [guest, path] of Object.entries(preopens)) {
    if (!store) initError('UVWASI_ENOTCAPABLE', NOTCAPABLE)
    const name = String(path)
    const absolute = name.startsWith('/') ? name : store.process.cwd() + '/' + name
    let target
    try {
      target = resolve({ type: directory, link: store.root, chain: [] }, absolute, { noLinks: true })
    } catch (error) {
      if (error === NOENT) initError('UVWASI_ENOENT', NOENT)
      if (error === NOTDIR) initError('UVWASI_ENOTDIR', NOTDIR)
      if (error === ACCESS) initError('UVWASI_EACCES', ACCESS)
      initError('UVWASI_ENOTCAPABLE', NOTCAPABLE)
    }
    if (!target.link.getNode().isDirectory()) initError('UVWASI_ENOTDIR', NOTDIR)
    attach(fds, fds.size, {
      ...target, type: directory, name: Buffer.from(guest), rights: directoryRights, inherited: supported, flags: 0,
    })
  }
}

function modified(entry) {
  const { link } = entry
  store.emit(new FsEvent(2, link.steps, link.getNode(), link))
}

function offset(value) {
  if (value < 0n) throw INVAL
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw OVERFLOW
  return Number(value)
}

export function transferFile(memory, entry, vectors, result, write, position) {
  requireRight(entry, write ? WRITE : READ)
  if (position !== undefined) requireRight(entry, SEEK)
  const { file } = entry
  let cursor = position === undefined ? file.position : offset(position)
  if (position === undefined && write && entry.flags & APPEND) cursor = file.getSize()
  let count = 0
  for (const vector of vectors) {
    if (!vector.length) continue
    const buffer = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
    const size = write ? file.write(buffer, 0, buffer.length, cursor) : file.read(buffer, 0, buffer.length, cursor)
    count += size
    cursor += size
    if (size < buffer.length) break
  }
  if (position === undefined && count) file.seekTo(cursor)
  if (write && count) modified(entry)
  memory.view.setUint32(result, count, true)
  return 0
}

function stat(memory, node, address) {
  memory.check(address, 64)
  memory.bytes.fill(0, address, address + 64)
  const write = (at, value) => memory.view.setBigUint64(address + at, BigInt(value), true)
  write(8, node.ino)
  memory.view.setUint8(address + 16, fileType(node))
  write(24, node.nlink)
  write(32, node.isSymlink() ? Buffer.byteLength(node.symlink) : node.getSize())
  write(40, BigInt(node.atime.getTime()) * 1000000n)
  write(48, BigInt(node.mtime.getTime()) * 1000000n)
  write(56, BigInt(node.ctime.getTime()) * 1000000n)
  return 0
}

// 锁定版本的 uvwasi 会把指定时间、当前时间以及未修改的另一侧一起转换为整秒。
function setTimes(link, access, modified, flags) {
  if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) return INVAL
  const node = link.getNode()
  const now = Date.now()
  function time(mode, value, prior) {
    if (mode === 1) return new Date(Number(BigInt.asUintN(64, value) / 1000000000n) * 1000)
    return new Date(Math.trunc((mode === 2 ? now : prior.getTime()) / 1000) * 1000)
  }
  node.atime = time(flags & 3, access, node.atime)
  node.mtime = time(flags >> 2, modified, node.mtime)
  store.emit(new FsEvent(3, link.steps, node, link))
  return 0
}

export function volumeCalls(fds) {
  function target(memory, fd, start, length, right) {
    const entry = fds.get(fd)
    requireRight(entry, right)
    return directoryEntry(entry, guestPath(memory, start, length))
  }

  function preopen(fd) {
    const entry = fds.get(fd)
    if (!entry) throw BADF
    if (!entry.name) throw INVAL
    return entry.name
  }
  return {
    path_link(memory, oldFd, lookup, oldStart, oldLength, newFd, newStart, newLength) {
      if (lookup & ~LOOKUP_FOLLOW) return INVAL
      const source = fds.get(oldFd)
      requireRight(source, LINK_SOURCE)
      requireRight(fds.get(newFd), LINK_TARGET)
      // Darwin 的 link 对源路径的末尾符号链接也取目标节点，两种 lookup 都需要检查目标归属。
      const { link } = resolve(source, guestPath(memory, oldStart, oldLength), { follow: true })
      const node = link.getNode()
      if (node.isDirectory()) return PERM
      return addLink(target(memory, newFd, newStart, newLength, LINK_TARGET), node)
    },
    path_symlink(memory, oldStart, oldLength, fd, start, length) {
      const destination = target(memory, fd, start, length, SYMLINK)
      const text = guestPath(memory, oldStart, oldLength)
      checkLinkText(text, 0)
      // 从链接所在目录核对已存在的嵌套链接。允许悬空链接，之后每次跟随都要重新核对。
      try {
        resolve({ type: directory, link: destination.parent, chain: destination.chain }, text, { follow: true })
      } catch (error) {
        if (error !== NOENT) throw error
      }
      return addLink(destination, undefined, text)
    },
    path_readlink(memory, fd, start, length, address, capacity, result) {
      const parent = fds.get(fd)
      requireRight(parent, READ_LINK)
      memory.check(address, capacity)
      memory.check(result, 4)
      const { link, chain } = resolve(parent, guestPath(memory, start, length), { metadata: true })
      const node = link.getNode()
      if (!node.isSymlink()) return INVAL
      checkLinkText(node.symlink, chain.length - parent.chain.length)
      const text = Buffer.from(node.symlink)
      // uvwasi 在目标后写入一个 NUL，返回长度不包含该字节。
      if (capacity <= text.length) return NOBUFS
      memory.bytes.set(text, address)
      memory.bytes[address + text.length] = 0
      memory.view.setUint32(result, text.length, true)
      return 0
    },
    fd_readdir(memory, fd, address, capacity, cookie, result) {
      return readDirectory(memory, fds.get(fd), address, capacity, cookie, result)
    },
    path_create_directory(memory, fd, start, length) {
      const { parent, key, link } = target(memory, fd, start, length, CREATE_DIRECTORY)
      if (link) return EXIST
      const created = store.createLink(parent, key, true, 0o777)
      store.emit(new FsEvent(0, created.steps, created.getNode(), created))
      return 0
    },
    path_remove_directory(memory, fd, start, length) {
      const { link } = target(memory, fd, start, length, REMOVE_DIRECTORY)
      if (!link) return NOENT
      if (!link.getNode().isDirectory()) return NOTDIR
      if (link.length) return NOTEMPTY
      remove(link)
      return 0
    },
    path_unlink_file(memory, fd, start, length) {
      const { link } = target(memory, fd, start, length, UNLINK_FILE)
      if (!link) return NOENT
      if (link.getNode().isDirectory()) return ISDIR
      remove(link)
      return 0
    },
    path_rename(memory, oldFd, oldStart, oldLength, newFd, newStart, newLength) {
      const source = target(memory, oldFd, oldStart, oldLength, RENAME_SOURCE)
      const destination = target(memory, newFd, newStart, newLength, RENAME_TARGET)
      return rename(source, destination)
    },
    fd_prestat_get(memory, fd, address) {
      memory.check(address, 8)
      const name = preopen(fd)
      memory.view.setUint32(address, 0, true)
      memory.view.setUint32(address + 4, name.length, true)
      return 0
    },
    fd_prestat_dir_name(memory, fd, address, length) {
      memory.check(address, length)
      const name = preopen(fd)
      if (length < name.length) return NOBUFS
      memory.bytes.set(name, address)
      return 0
    },
    path_open(memory, fd, lookup, start, length, flags, rights, inherited, fdFlags, result) {
      memory.check(result, 4)
      const parent = fds.get(fd)
      requireRight(parent, OPEN)
      if (lookup & ~LOOKUP_FOLLOW || flags & ~15 || fdFlags & ~31) return INVAL
      if ((rights | inherited) & ~parent.inherited) return NOTCAPABLE
      if (flags & CREATE) requireRight(parent, CREATE_FILE)
      if (flags & TRUNCATE) requireRight(parent, PATH_SIZE)
      if (flags & DIRECTORY && flags & CREATE) return INVAL
      const create = flags & CREATE ? flags & EXCLUSIVE ? 'exclusive' : true : false
      const target = resolve(parent, guestPath(memory, start, length), { follow: lookup & LOOKUP_FOLLOW, create })
      const node = target.link.getNode()
      const dir = node.isDirectory()
      if (flags & DIRECTORY && !dir) return NOTDIR
      if (dir && (rights & WRITE || flags & (TRUNCATE | CREATE))) return ISDIR
      if (!dir && !node.isFile()) return NOTCAPABLE
      if (rights & READ && !node.canRead()) return ACCESS
      if ((rights & (WRITE | SET_SIZE | ALLOCATE) || flags & TRUNCATE) && !node.canWrite()) return ACCESS
      if (flags & TRUNCATE) {
        node.truncate()
        modified(target)
      }
      let id = 3
      while (fds.has(id)) id++
      attach(fds, id, {
        ...target, type: dir ? directory : regular, flags: fdFlags,
        rights: rights & (dir ? directoryRights : fileRights), inherited: dir ? inherited : 0n,
      })
      memory.view.setUint32(result, id, true)
      return 0
    },
    fd_filestat_get(memory, fd, address) {
      const entry = fds.get(fd)
      requireRight(entry, STAT)
      return stat(memory, entry.file.node, address)
    },
    path_filestat_get(memory, fd, lookup, start, length, address) {
      if (lookup & ~LOOKUP_FOLLOW) return INVAL
      const parent = fds.get(fd)
      requireRight(parent, PATH_STAT)
      const target = resolve(parent, guestPath(memory, start, length), { follow: lookup & LOOKUP_FOLLOW, metadata: true })
      return stat(memory, target.link.getNode(), address)
    },
    fd_filestat_set_size(memory, fd, size) {
      const entry = fds.get(fd)
      requireRight(entry, SET_SIZE)
      entry.file.truncate(offset(size))
      modified(entry)
      return 0
    },
    fd_allocate(memory, fd, start, length) {
      const entry = fds.get(fd)
      requireRight(entry, ALLOCATE)
      if (start < 0n || length < 0n) return INVAL
      const end = offset(start + length)
      if (end > entry.file.getSize()) {
        try {
          entry.file.truncate(end)
        } catch (error) {
          if (error instanceof RangeError) return NOMEM
          throw error
        }
        modified(entry)
      }
      return 0
    },
    fd_filestat_set_times(memory, fd, access, modified, flags) {
      const entry = fds.get(fd)
      requireRight(entry, SET_TIMES)
      return setTimes(entry.link, access, modified, flags)
    },
    path_filestat_set_times(memory, fd, lookup, start, length, access, modified, flags) {
      if (lookup & ~LOOKUP_FOLLOW) return INVAL
      const parent = fds.get(fd)
      requireRight(parent, PATH_TIMES)
      const { link } = resolve(parent, guestPath(memory, start, length), { follow: lookup & LOOKUP_FOLLOW, metadata: true })
      return setTimes(link, access, modified, flags)
    },
    fd_tell(memory, fd, result) {
      memory.check(result, 8)
      const entry = fds.get(fd)
      requireRight(entry, TELL)
      memory.view.setBigUint64(result, BigInt(entry.file.position), true)
      return 0
    },
    fd_seek(memory, fd, delta, whence, result) {
      memory.check(result, 8)
      const entry = fds.get(fd)
      requireRight(entry, SEEK)
      if (whence > 2) return INVAL
      const { file } = entry
      const base = whence === 0 ? 0 : whence === 1 ? file.position : file.getSize()
      file.seekTo(offset(BigInt(base) + BigInt.asIntN(64, delta)))
      memory.view.setBigUint64(result, BigInt(file.position), true)
      return 0
    },
    fd_pread(memory, fd, start, count, position, result) {
      memory.check(result, 4)
      return transferFile(memory, fds.get(fd), memory.vectors(start, count), result, false, position)
    },
    fd_pwrite(memory, fd, start, count, position, result) {
      memory.check(result, 4)
      return transferFile(memory, fds.get(fd), memory.vectors(start, count), result, true, position)
    },
  }
}
