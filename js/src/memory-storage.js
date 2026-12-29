import path from 'path-browserify'
import { memoryTree, onVolumeChange } from './memory-volume'

// 只交付显式授权的文件。项目源码、懒加载资源和套接字不作为会话数据复制。
export async function attachMemory(request, fs, { memoryMounts: points, sessionId }) {
  if (!points?.length) return
  const tree = memoryTree(fs)
  let sequence = 0
  const mounts = []
  const byInode = new WeakMap()
  const linkIds = new WeakMap()
  function remember(node, file) {
    if (!byInode.has(node)) byInode.set(node, new Set())
    byInode.get(node).add(file)
  }
  function lookup(file) {
    const result = tree.walk(file, false, false, false)
    return result.ok ? result.value : undefined
  }
  for (const point of points) {
    const prefix = point === '/' ? '/' : point + '/'
    const versions = new Map()
    const files = await request('memory', [point, 'open']).promise
    const links = new Map()
    const metadata = []
    if (point !== '/') fs.mkdirSync(point, { recursive: true })
    for (const [name, version, value] of files.sort(([a], [b]) => a.length - b.length)) {
      const file = prefix + name
      const kind = value.mode & 0o170000
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (kind === 0o040000) fs.mkdirSync(file, { recursive: true })
      else if (kind === 0o120000) fs.symlinkSync(value.target, file)
      else if (value.link && links.has(value.link)) fs.linkSync(links.get(value.link), file)
      else fs.writeFileSync(file, Buffer.from(value.data, 'base64'))
      const node = lookup(file).getNode()
      if (value.link) {
        links.set(value.link, file)
        linkIds.set(node, value.link)
      }
      remember(node, file)
      versions.set(name, version)
      metadata.push([node, value])
    }
    for (const [node, value] of metadata) {
      node.mode = value.mode
      node.mtime = new Date(value.mtime)
      node.atime = new Date(value.atime ?? value.mtime)
    }
    mounts.push({ point, prefix, versions, dirty: new Set(), writing: [] })
  }
  mounts.sort((a, b) => b.prefix.length - a.prefix.length)
  function mark(file, recursive = false) {
    if (request.volume?.(file)) return
    const mount = mounts.find(({ point, prefix }) => file === point || file.startsWith(prefix))
    if (!mount) return
    const name = file.slice(mount.prefix.length)
    if (name) mount.dirty.add(name)
    if (!recursive) return
    // 上一次提交可能还没拿到版本号。目录改名时也要删除正在写入的旧子路径。
    for (const old of [...mount.versions.keys(), ...mount.writing]) {
      if (!name || old.startsWith(name + '/')) mount.dirty.add(old)
    }
    function children(link, key) {
      if (!link?.getNode().isDirectory()) return
      for (const [part, child] of link.children) {
        if (part === '.' || part === '..') continue
        const next = key ? key + '/' + part : part
        mount.dirty.add(next)
        remember(child.getNode(), mount.prefix + next)
        children(child, next)
      }
    }
    children(lookup(file), name)
  }
  function describe(file) {
    const node = lookup(file)?.getNode()
    if (!node) return null
    const meta = { mode: node.mode, atime: +node.atime, mtime: +node.mtime }
    if (node.isDirectory()) return meta
    if (node.isSymlink()) return { ...meta, target: node.symlink }
    if (!node.isFile()) return null
    if (node.nlink > 1) {
      if (!linkIds.has(node)) linkIds.set(node, sessionId + '-' + ++sequence)
      meta.link = linkIds.get(node)
    }
    return { ...meta, data: node.buf?.subarray(0, node.size).toString('base64') ?? '' }
  }
  let pending
  let queued = false
  async function flush(background = false) {
    while (pending || mounts.some(mount => mount.dirty.size)) {
      if (!pending) {
        const mount = mounts.find(item => item.dirty.size)
        const { point, prefix, dirty, versions } = mount
        const changes = []
        for (const name of dirty) {
          const value = describe(prefix + name)
          if (value || versions.has(name)) changes.push([name, versions.get(name) ?? 0, value])
        }
        dirty.clear()
        if (!changes.length) continue
        mount.writing = changes.map(([name]) => name)
        pending = request('memory', [point, 'commit', changes]).promise.then(version => {
          for (const [name, , value] of changes) {
            if (value) versions.set(name, version)
            else versions.delete(name)
          }
        }).finally(() => {
          mount.writing = []
        }).then(() => {
          pending = undefined
        })
      }
      const operation = pending
      try {
        await operation
      } catch (error) {
        if (background) return
        if (pending === operation) pending = undefined
        throw error
      }
    }
  }
  request.flushMemory = flush
  onVolumeChange(fs, ({ steps, oldSteps, node }) => {
    const file = steps.join('/')
    if (file === request.loadingResource) return
    if (oldSteps) mark(oldSteps.join('/'), node.isDirectory())
    if (node.isFile()) {
      remember(node, file)
      const aliases = byInode.get(node)
      for (const alias of aliases) {
        if (alias === file || lookup(alias)?.getNode() === node) mark(alias)
        else aliases.delete(alias)
      }
    } else mark(file, !!oldSteps)
    if (!queued) {
      queued = true
      queueMicrotask(() => {
        queued = false
        flush(true)
      })
    }
  })
}
